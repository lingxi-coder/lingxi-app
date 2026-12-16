use super::init;
use super::permission_mode_preference;
use crate::argv::Argv;

/// A scrubbed subprocess must never inherit a remembered or requested permission mode.
pub(crate) fn subprocess_env_scrubbed() -> bool {
    let key = format!("{}SUBPROCESS_ENV_SCRUB", branding::ENV_PREFIX);
    // Match the pinned runtime's sandbox policy for both kinds of child process.
    let keys = [key.as_str(), "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB"];
    keys.iter()
        .any(|name| lingxi_core::host::env::is_env_truthy(std::env::var(name).ok().as_deref()))
}

/// Check the mode resolved for the workspace that will actually run.
pub(crate) async fn enforce_permission_mode_safety(
    argv: &Argv,
    mode: permission::PermissionMode,
) -> Result<(), String> {
    if argv.restricted_enabled()
        && (mode == permission::PermissionMode::BypassPermissions
            || argv.dangerously_skip_permissions
            || argv.allow_dangerously_skip_permissions)
    {
        return Err("bypassPermissions not supported in restricted mode".into());
    }
    if mode == permission::PermissionMode::BypassPermissions || argv.dangerously_skip_permissions {
        permission::enforce_bypass_safety(&crate::bypass_env::RealBypassEnv::new()).await?;
    }
    Ok(())
}

/// Resolve the session permission mode (and any suppression notice) from CLI
/// flags + merged `settings.json` — the shared resolver every dispatch path
/// uses so the one-shot/print, interactive TUI, and stdio-REPL paths all see
/// the SAME `initialPermissionModeFromCLI` result.
///
/// This is `read_cli_mode_settings` + `permission::initial_permission_mode_from_cli`,
/// with NO bypass-safety guard: dispatch checks the result before runtime
/// construction, after a selected resume workspace has been identified. Returns
/// `(mode, notice)` where `notice` is `Some` when the bypass killswitch
/// suppressed a requested bypass, OR when the auto-mode availability gate
/// downgraded a requested `auto` (`permissionModeNotification`).
///
/// The auto-mode gate (claude-code `xms` mode-load downgrade + the
/// `kickOutOfAutoIfNeeded` notification) runs AFTER the pure
/// `initialPermissionModeFromCLI` resolution: when the resolved mode is `Auto`
/// (including its built-in fresh-session fallback) but auto mode is unavailable (`disableAutoMode` settings killswitch or the
/// active model does not support it), the mode is downgraded to `Default`. The
/// gate reason is surfaced when Auto came from an explicit CLI/trusted settings
/// source, or an agent was selected whose frontmatter is not resolved here.
/// The built-in Auto fallback stays silent when it is denied. Agent-frontmatter
/// notice parity remains unverified until the later agent-resolution boundary.
/// The local denial circuit-breaker is fresh at boot (never tripped); Statsig
/// remote-disable is a documented omission. The provider is resolved as
/// `"firstParty"` at this CLI surface (multi-provider provider-mapping into the
/// gate is deferred — see [`permission::auto_gate`]).
/// Is `auto` an available Shift+Tab cycle target for this launch?
///
/// `I1(e)` in claude-code 2.1.270 (`src_178976794.js`) is
/// `!!e.isAutoModeAvailable && aC()`, and `sKe`'s `plan` / `bypassPermissions`
/// arms consult it before falling through to `default`. This is the `aC()`
/// half, evaluated from the same inputs [`resolve_permission_mode`] feeds the
/// boot downgrade; the circuit breaker is fresh at boot and the provider is
/// `"firstParty"` at this CLI surface, exactly as there.
pub(crate) fn auto_mode_cycle_available(argv: &Argv) -> bool {
    let cwd = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
    auto_mode_cycle_available_at(argv, &cwd)
}

pub(crate) fn auto_mode_cycle_available_at(argv: &Argv, cwd: &std::path::Path) -> bool {
    let settings = read_cli_mode_settings_at(argv, cwd);
    let model = argv
        .model
        .clone()
        .unwrap_or_else(|| harness_runtime::desktop::DesktopConfig::default().default_model);
    permission::auto_mode_available(&permission::AutoGateInputs {
        disabled_by_settings: settings.auto_mode_disabled,
        circuit_broken: false,
        model,
        provider: "firstParty".to_string(),
    })
}

pub(crate) fn resolve_permission_mode(argv: &Argv) -> (permission::PermissionMode, Option<String>) {
    let cwd = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
    resolve_permission_mode_at(argv, &cwd)
}

pub(crate) fn resolve_permission_mode_at(
    argv: &Argv,
    cwd: &std::path::Path,
) -> (permission::PermissionMode, Option<String>) {
    let mut settings = read_cli_mode_settings_at(argv, cwd);
    if let Some(mode) = permission_mode_preference::load(argv) {
        settings.default_mode = Some(mode);
        // A remembered mode is the user's last interactive pick — trusted,
        // same as userSettings for `C(e)`.
        settings.auto_default_from_trusted = mode == permission::PermissionMode::Auto;
        settings.bypass_default_from_trusted =
            mode == permission::PermissionMode::BypassPermissions;
    }
    let env_scrub_active = subprocess_env_scrubbed();
    // MODE-FRONTMATTER-04: the selected main-thread agent's frontmatter
    // `permissionMode` sits between the CLI override and the settings
    // `defaultMode`. The agent catalog is resolved later in
    // `harness_runtime::desktop::build()`, so this early CLI pass cannot see it yet; the
    // composition root re-applies the same precedence once it knows which
    // agent actually won.
    let agent_frontmatter_mode: Option<permission::PermissionMode> = None;
    let (mode, notice) = permission::initial_permission_mode_from_cli(
        argv.permission_mode.as_deref(),
        argv.dangerously_skip_permissions,
        agent_frontmatter_mode,
        env_scrub_active,
        &settings,
    );
    if mode != permission::PermissionMode::Auto {
        return (mode, notice);
    }
    // Auto was resolved (explicitly or as the fresh-session fallback). Apply
    // the availability gate; the notice below is source-sensitive.
    let model = argv
        .model
        .clone()
        .unwrap_or_else(|| harness_runtime::desktop::DesktopConfig::default().default_model);
    let inputs = permission::AutoGateInputs {
        disabled_by_settings: settings.auto_mode_disabled,
        circuit_broken: false,
        model,
        provider: "firstParty".to_string(),
    };
    apply_boot_auto_mode_gate(argv, &settings, mode, notice, &inputs)
}

fn apply_boot_auto_mode_gate(
    argv: &Argv,
    settings: &permission::CliModeSettings,
    mode: permission::PermissionMode,
    notice: Option<String>,
    inputs: &permission::AutoGateInputs,
) -> (permission::PermissionMode, Option<String>) {
    match permission::apply_auto_mode_gate(mode, inputs) {
        (permission::PermissionMode::Auto, _) => (mode, notice),
        (downgraded, Some(reason)) => {
            if should_surface_auto_mode_gate_notice(argv, settings) {
                (downgraded, Some(reason.message().to_string()))
            } else {
                (downgraded, notice)
            }
        }
        (downgraded, None) => (downgraded, notice),
    }
}

fn should_surface_auto_mode_gate_notice(
    argv: &Argv,
    settings: &permission::CliModeSettings,
) -> bool {
    argv.permission_mode
        .as_deref()
        .is_some_and(|raw| permission::permission_mode_from_cli_string(raw) == permission::PermissionMode::Auto)
        || settings.auto_default_from_trusted
        // The selected agent's frontmatter mode is resolved later by the
        // composition root. Preserve the notice conservatively until that
        // source can participate in this early boot decision.
        || argv.agent.is_some()
}

/// Build [`permission::CliModeSettings`] from the merged user+project
/// `settings.json` files (the bypass-killswitch + settings `defaultMode`
/// inputs the mode resolver reads).
///
/// Reads the user `~/.lingxi/settings.json` then the project
/// `<cwd>/.lingxi/settings.json` raw, deriving the two fields via the existing
/// `permission` helpers: `defaultMode` takes project-wins precedence (project
/// read last), and the bypass-disable killswitch is sticky (set by any tier).
/// On any load failure (missing/unreadable/malformed file) it degrades to the
/// no-op default `{ default_mode: None, bypass_disabled: false }` — a faithful
/// port of TS `getSettings_DEPRECATED() || {}`.
///
/// Explicit `--settings` is read after ambient files so it remains effective
/// in restricted mode even while user/project/local files are suppressed.
pub(crate) fn read_cli_mode_settings(parsed: &Argv) -> permission::CliModeSettings {
    let cwd = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
    read_cli_mode_settings_at(parsed, &cwd)
}

fn read_cli_mode_settings_at(
    parsed: &Argv,
    project_dir: &std::path::Path,
) -> permission::CliModeSettings {
    // `--setting-sources <user,project,local>` gates which settings files this
    // permission-mode reader consults too (claude scopes ALL settings loading,
    // not just providers/routing). `None` ⟶ both layers (default).
    let (incl_user, incl_project, incl_local) = if parsed.restricted_enabled() {
        (false, false, false)
    } else {
        init::settings_file_source_flags(parsed.setting_sources.as_deref())
    };
    let mut default_mode = None;
    let mut bypass_disabled = false;
    let mut auto_mode_disabled = false;
    // MODE-SETTINGS-AUTO-TRUST-01: track whether a TRUSTED tier declared
    // `defaultMode: auto`. At this CLI surface only the user (`~/.lingxi`) tier
    // is trusted; the project (`.lingxi`) tier is repo-controllable. When the
    // merged `default_mode` ends up `auto` but no trusted tier granted it, the
    // resolver drops it (a committed project settings file cannot enable
    // classifier-driven auto-accept mode).
    let mut auto_default_from_trusted = false;
    // 2.1.257 `C("bypassPermissions")`: sticky true if ANY trusted tier
    // declared bypass. Project/local cannot grant it.
    let mut bypass_default_from_trusted = false;
    // 2.1.318 `Ugt`: only persistent user/managed settings grant background
    // bypass consent. Invocation-only --settings does not count.
    let mut skip_dangerous_mode_permission_prompt = false;
    let home = incl_user
        .then(|| crate::run::lingxi_home_dir().join("settings.json"))
        .map(|p| {
            (
                p,
                permission::PermissionRuleSource::Settings(lingxi_core::types::SettingsScope::User),
            )
        });
    let proj = incl_project
        .then(|| project_dir.join(branding::DOT_DIR).join("settings.json"))
        .map(|p| {
            (
                p,
                permission::PermissionRuleSource::Settings(
                    lingxi_core::types::SettingsScope::Project,
                ),
            )
        });
    let local = incl_local.then(|| {
        (
            project_dir
                .join(branding::DOT_DIR)
                .join("settings.local.json"),
            permission::PermissionRuleSource::Settings(lingxi_core::types::SettingsScope::Local),
        )
    });
    // Ascending priority. Only the user file may grant persistent consent.
    for (path, source) in [home, proj, local].into_iter().flatten() {
        if let Ok(raw) = std::fs::read_to_string(&path) {
            if let Some(m) = permission::default_mode_from_settings_json(&raw) {
                default_mode = Some(m);
                if permission::loader::auto_mode_grantable_by_source(source) {
                    if m == permission::PermissionMode::Auto {
                        auto_default_from_trusted = true;
                    }
                    if m == permission::PermissionMode::BypassPermissions {
                        bypass_default_from_trusted = true;
                    }
                }
            }
            if permission::bypass_permissions_disabled_from_settings_json(&raw) {
                bypass_disabled = true;
            }
            if permission::auto_mode_disabled_from_settings_json(&raw) {
                auto_mode_disabled = true;
            }
            // `Ugt()` reads only userSettings and policySettings. This loop
            // loads user/project files, so only its user row can grant consent.
            if source
                == permission::PermissionRuleSource::Settings(
                    lingxi_core::types::SettingsScope::User,
                )
                && permission::loader::skip_dangerous_mode_permission_prompt_from_settings_json(
                    &raw,
                )
            {
                skip_dangerous_mode_permission_prompt = true;
            }
        }
    }
    if let Some(raw) = parsed
        .settings
        .as_deref()
        .and_then(|_| init::parse_flag_settings(parsed.settings.as_deref()))
        .and_then(|settings| serde_json::to_string(&settings).ok())
    {
        let source = permission::PermissionRuleSource::FlagSettings;
        if let Some(m) = permission::default_mode_from_settings_json(&raw) {
            default_mode = Some(m);
            if permission::loader::auto_mode_grantable_by_source(source) {
                if m == permission::PermissionMode::Auto {
                    auto_default_from_trusted = true;
                }
                if m == permission::PermissionMode::BypassPermissions {
                    bypass_default_from_trusted = true;
                }
            }
        }
        if permission::bypass_permissions_disabled_from_settings_json(&raw) {
            bypass_disabled = true;
        }
        if permission::auto_mode_disabled_from_settings_json(&raw) {
            auto_mode_disabled = true;
        }
    }
    // MODE-BG-DISCLAIMER-02: bg-session downgrade inputs. `is_bg_session` is
    // `LINGXI_SESSION_KIND == "bg"` (claude-code `CLAUDE_CODE_SESSION_KIND`);
    // `bypass_permissions_mode_accepted` is the persisted global-config flag
    // (`St().bypassPermissionsModeAccepted`), read best-effort (absent ⇒ false,
    // i.e. the gate may trip — over-ask safe).
    let is_bg_session = std::env::var(format!("{}SESSION_KIND", branding::ENV_PREFIX))
        .ok()
        .as_deref()
        == Some("bg");
    let bypass_permissions_mode_accepted = migrations::global_config::global_config_path()
        .and_then(|p| migrations::global_config::read_map(&p).ok())
        .and_then(|m| {
            m.get("bypassPermissionsModeAccepted")
                .and_then(|v| v.as_bool())
        })
        .unwrap_or(false);
    permission::CliModeSettings {
        default_mode,
        bypass_disabled,
        auto_mode_disabled,
        auto_default_from_trusted,
        bypass_default_from_trusted,
        is_bg_session,
        skip_dangerous_mode_permission_prompt,
        bypass_permissions_mode_accepted,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invocation_settings_do_not_grant_persistent_background_bypass_consent() {
        let cwd = tempfile::tempdir().unwrap();
        let argv = Argv {
            setting_sources: Some("project".into()),
            settings: Some(r#"{"skipDangerousModePermissionPrompt":true}"#.into()),
            ..Argv::default()
        };
        let settings = read_cli_mode_settings_at(&argv, cwd.path());
        assert!(!settings.skip_dangerous_mode_permission_prompt);
    }

    #[test]
    fn permission_mode_uses_selected_workspace_and_respects_explicit_override() {
        let root = tempfile::tempdir().unwrap();
        let origin = root.path().join("origin");
        let resumed = root.path().join("resumed");
        for (workspace, mode) in [(&origin, "acceptEdits"), (&resumed, "plan")] {
            let settings_dir = workspace.join(branding::DOT_DIR);
            std::fs::create_dir_all(&settings_dir).unwrap();
            std::fs::write(
                settings_dir.join("settings.json"),
                format!(r#"{{"permissions":{{"defaultMode":"{mode}"}}}}"#),
            )
            .unwrap();
        }
        let argv = Argv {
            setting_sources: Some("project".into()),
            ..Argv::default()
        };
        assert_eq!(
            resolve_permission_mode_at(&argv, &origin).0,
            permission::PermissionMode::AcceptEdits
        );
        assert_eq!(
            resolve_permission_mode_at(&argv, &resumed).0,
            permission::PermissionMode::Plan
        );
        let explicit = Argv {
            permission_mode: Some("default".into()),
            ..argv
        };
        assert_eq!(
            resolve_permission_mode_at(&explicit, &resumed).0,
            permission::PermissionMode::Default
        );
        std::fs::write(
            resumed.join(branding::DOT_DIR).join("settings.json"),
            r#"{"permissions":{"disableBypassPermissionsMode":"disable"}}"#,
        )
        .unwrap();
        let bypass = Argv {
            permission_mode: Some("bypassPermissions".into()),
            ..explicit
        };
        assert_eq!(
            resolve_permission_mode_at(&bypass, &origin).0,
            permission::PermissionMode::BypassPermissions
        );
        let (blocked, notice) = resolve_permission_mode_at(&bypass, &resumed);
        assert_ne!(blocked, permission::PermissionMode::BypassPermissions);
        assert!(notice.is_some());
    }

    fn settings(
        default_mode: Option<permission::PermissionMode>,
        auto_default_from_trusted: bool,
    ) -> permission::CliModeSettings {
        permission::CliModeSettings {
            default_mode,
            bypass_disabled: false,
            auto_mode_disabled: false,
            auto_default_from_trusted,
            bypass_default_from_trusted: false,
            is_bg_session: false,
            skip_dangerous_mode_permission_prompt: false,
            bypass_permissions_mode_accepted: false,
        }
    }

    fn unsupported_model_argv() -> Argv {
        let mut argv = Argv::default();
        argv.model = Some("claude-sonnet-4-5".to_string());
        argv
    }

    fn resolve_from_inputs(
        argv: &Argv,
        settings: &permission::CliModeSettings,
    ) -> (permission::PermissionMode, Option<String>) {
        let (mode, notice) = permission::initial_permission_mode_from_cli_with_ide(
            argv.permission_mode.as_deref(),
            argv.dangerously_skip_permissions,
            None,
            false,
            settings,
            permission::IdeSessionInputs::NONE,
        );
        let model = argv
            .model
            .clone()
            .unwrap_or_else(|| harness_runtime::desktop::DesktopConfig::default().default_model);
        let inputs = permission::AutoGateInputs {
            disabled_by_settings: settings.auto_mode_disabled,
            circuit_broken: false,
            model,
            provider: "firstParty".to_string(),
        };
        apply_boot_auto_mode_gate(argv, settings, mode, notice, &inputs)
    }

    #[test]
    fn builtin_auto_fallback_denial_is_silent() {
        let argv = unsupported_model_argv();
        let (mode, notice) = resolve_from_inputs(&argv, &settings(None, false));

        assert_eq!(mode, permission::PermissionMode::Default);
        assert_eq!(notice, None);
    }

    #[test]
    fn explicit_cli_auto_denial_keeps_notice() {
        let mut argv = unsupported_model_argv();
        argv.permission_mode = Some("auto".to_string());
        let (mode, notice) = resolve_from_inputs(&argv, &settings(None, false));

        assert_eq!(mode, permission::PermissionMode::Default);
        assert_eq!(
            notice.as_deref(),
            Some("auto mode unavailable for this model")
        );
    }

    #[test]
    fn trusted_stored_auto_denial_keeps_notice() {
        let argv = unsupported_model_argv();
        let stored = settings(Some(permission::PermissionMode::Auto), true);
        let (mode, notice) = resolve_from_inputs(&argv, &stored);

        assert_eq!(mode, permission::PermissionMode::Default);
        assert_eq!(
            notice.as_deref(),
            Some("auto mode unavailable for this model")
        );
    }

    #[test]
    fn untrusted_project_auto_is_rejected_without_gate_notice() {
        let argv = unsupported_model_argv();
        let project = settings(Some(permission::PermissionMode::Auto), false);
        let (mode, notice) = resolve_from_inputs(&argv, &project);

        assert_eq!(mode, permission::PermissionMode::Default);
        assert_eq!(notice, None);
    }

    #[test]
    fn selected_agent_keeps_notice_until_frontmatter_is_resolved() {
        let mut argv = unsupported_model_argv();
        argv.agent = Some("selected-agent".to_string());
        let (mode, notice) = resolve_from_inputs(&argv, &settings(None, false));

        assert_eq!(mode, permission::PermissionMode::Default);
        assert_eq!(
            notice.as_deref(),
            Some("auto mode unavailable for this model")
        );
    }
}
