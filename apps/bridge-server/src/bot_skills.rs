//! Bot skill templates and the model-facing state of a running Bot.
//! A template selects skills only. It never changes the transcript's conversation mode.
use command_api::{builtins, CommandRegistry, CommandSource, SlashCommand, SlashCommandKind};
use serde::Deserialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};

#[derive(Debug, Deserialize)]
#[serde(tag = "mode", rename_all = "lowercase", deny_unknown_fields)]
pub enum Profile {
    Chat,
    Code,
    Custom { enabled: Vec<String> },
}

fn eligible(command: &SlashCommand) -> bool {
    // The desktop Skill loader maps Rust handlers and MCP slash prompts to
    // SkillCommandType::Other, even when the palette labels them as prompts.
    command.is_prompt()
        && command.is_enabled
        && !command.disable_model_invocation
        && matches!(
            command.kind,
            SlashCommandKind::Markdown { .. }
                | SlashCommandKind::Plugin { .. }
                | SlashCommandKind::Bundled { .. }
        )
}

// Respect the session-modes declaration, including the default for legacy
// skills. Desktop only registers local-app in Code even if its file names both.
fn in_template(command: &SlashCommand, mode: &str) -> bool {
    if mode == "chat"
        && command.loaded_from.as_deref() == Some(harness_runtime::local_apps::SKILL_LOADED_FROM)
    {
        return false;
    }
    let modes = match &command.kind {
        SlashCommandKind::Markdown { frontmatter, .. }
        | SlashCommandKind::Plugin { frontmatter, .. }
        | SlashCommandKind::Bundled { frontmatter, .. } => frontmatter.session_modes.as_ref(),
        _ => None,
    };
    modes.map_or(mode == "code", |modes| modes.iter().any(|m| m == mode))
}

impl Profile {
    /// Both the Skill tool and the prompt listing read this same registry.
    pub(crate) fn apply(self, registry: &mut CommandRegistry) -> HashSet<String> {
        let names = match self {
            Self::Custom { enabled } => enabled,
            Self::Chat | Self::Code => {
                let mode = if matches!(self, Self::Chat) {
                    "chat"
                } else {
                    "code"
                };
                registry
                    .list_all()
                    .into_iter()
                    .filter(|c| eligible(c) && in_template(c, mode))
                    .filter_map(|c| c.name.string_at("").map(str::to_owned))
                    .collect()
            }
        };
        let selected = names.iter().cloned().collect::<HashSet<_>>();
        registry.set_session_skill_allowlist(Some(names));
        // The general session allowlist also grants "vendor:notes" for "notes".
        // The picker has independent switches. Keep an unselected qualified
        // command manually invocable but out of the model's loader and listing.
        let collisions: Vec<_> = registry
            .list_all()
            .into_iter()
            .filter(|command| {
                eligible(command)
                    && command
                        .name
                        .string_at("")
                        .is_some_and(|name| name.contains(':') && !selected.contains(name))
                    && registry.session_skill_allowed(command)
            })
            .cloned()
            .collect();
        let mut masked = HashSet::new();
        for mut command in collisions {
            masked.insert(command.name.string_at("").unwrap().to_owned());
            command.disable_model_invocation = true;
            registry.register_command(command);
        }
        masked
    }
}

/// The detached settings reader has no model, session, credentials, plugin
/// lifecycle or connected servers. Reuse the command producers and markdown
/// parser, then let live sessions supply their additional commands and gates.
pub async fn preview(home: &Path, cwd: &Path, folders: &[PathBuf]) -> String {
    catalog(&preview_registry(home, cwd, folders).await, None)
}

async fn preview_registry(home: &Path, cwd: &Path, folders: &[PathBuf]) -> CommandRegistry {
    let mut reg = CommandRegistry::new();
    builtins::register_all_builtin_commands(&mut reg);
    let cron = std::env::var("CLAUDE_CODE_DISABLE_CRON")
        .ok()
        .is_none_or(|s| s.is_empty());
    builtins::register_bundled_skills(&mut reg, cron);
    let media_root = Path::new("cross-platform-media-skill").join(tool_media::skill::NAME);
    let media = command_api::parse_skill_command_markdown(
        tool_media::skill::MARKDOWN,
        media_root.join("SKILL.md"),
        media_root,
        CommandSource::Bundled,
    );
    let mut media_command = command_api::build_skill_command(&media, CommandSource::Bundled);
    if let SlashCommandKind::Markdown { frontmatter, .. } = &mut media_command.kind {
        frontmatter.session_modes = Some(vec!["chat".into(), "code".into()]);
    }
    reg.register_command(media_command);
    let managed = lingxi_core::host::live_sessions::managed_settings_dir();
    let user = dirs::home_dir().unwrap_or_else(|| home.to_owned());
    // Include all bound folders in the picker. A project skill can be available
    // in its own workspace without being loaded in the Bot's other chats.
    let roots = |tier: &str| {
        folders
            .iter()
            .map(|dir| dir.join(branding::DOT_DIR).join(tier))
            .collect::<Vec<_>>()
    };
    builtins::load_and_register_custom_commands_with_roots(
        &mut reg,
        cwd,
        home,
        &managed,
        &user,
        &roots("commands"),
    )
    .await;
    builtins::load_and_register_skill_commands_with_roots(
        &mut reg,
        cwd,
        home,
        Some(&managed),
        &user,
        &roots("skills"),
    )
    .await;
    harness_runtime::inline_visualization::register_skill(
        &mut reg,
        &["Visualization".into(), "Bash".into()],
        "Bash",
    );
    harness_runtime::local_apps::register_skill(
        &mut reg,
        &[local_app::TOOL_NAME.into(), "Bash".into()],
        Some("Bash"),
    );
    builtins::bundled::register_decision_skill(&mut reg);
    reg
}

/// Only names and descriptions leave the registry. A detached preview never
/// asserts that a skill is loaded. Live means the model can resolve it through Skill.
pub(crate) fn catalog(registry: &CommandRegistry, live: Option<&HashSet<String>>) -> String {
    let skills: Vec<_> = registry
        .list_all()
        .into_iter()
        .filter_map(|command| {
            let name = command.name.string_at("")?;
            if !eligible(command) && !live.is_some_and(|masked| masked.contains(name)) {
                return None;
            }
            Some(serde_json::json!({
                "name": name,
                "description": command.description.string_at("").unwrap_or_default(),
                "source": crate::router::command_source_string(command.source),
                "chat": in_template(command, "chat"),
                "code": in_template(command, "code"),
                "loaded": live.map(|_| eligible(command) && registry.session_skill_allowed(command)),
            }))
        })
        .collect();
    serde_json::json!({"botSkills": skills}).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rows(registry: &CommandRegistry, live: bool) -> Vec<serde_json::Value> {
        let catalog_json = catalog(registry, live.then_some(&HashSet::new()));
        serde_json::from_str::<serde_json::Value>(&catalog_json).unwrap()["botSkills"]
            .as_array()
            .unwrap()
            .clone()
    }

    #[test]
    fn bot_skills_grants_do_not_enable_unselected_namespaced_skills() {
        let mut registry = CommandRegistry::new();
        builtins::register_bundled_skills(&mut registry, true);
        let mut scoped = registry.resolve(&"simplify".into()).unwrap().clone();
        scoped.name = "project:simplify".into();
        registry.register_command(scoped);
        let masked = Profile::Custom {
            enabled: vec!["simplify".into()],
        }
        .apply(&mut registry);
        assert!(
            registry
                .resolve(&"project:simplify".into())
                .unwrap()
                .disable_model_invocation
        );
        let result: serde_json::Value =
            serde_json::from_str(&catalog(&registry, Some(&masked))).unwrap();
        let entries = result["botSkills"].as_array().unwrap();
        assert!(entries
            .iter()
            .any(|e| e["name"] == "simplify" && e["loaded"] == true));
        assert!(entries
            .iter()
            .any(|e| e["name"] == "project:simplify" && e["loaded"] == false));
    }

    #[tokio::test]
    async fn bot_skills_templates_custom_and_live_capability_gates() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        let cwd = dir.path().join("workspace");
        std::fs::create_dir(&cwd).unwrap();
        for (name, extra) in [
            ("bot-brief", "session-modes: [chat]"),
            ("legacy", ""),
            ("manual", "disable-model-invocation: true"),
        ] {
            let path = home.join("skills").join(name);
            std::fs::create_dir_all(&path).unwrap();
            let markdown = format!(
                "---\nname: {name}\ndescription: Test {name}\n{extra}\n---\nprivate instructions"
            );
            std::fs::write(path.join("SKILL.md"), markdown).unwrap();
        }
        let mut registry = preview_registry(&home, &cwd, &[]).await;
        let offline = rows(&registry, false);
        assert!(offline.iter().all(|row| row["loaded"].is_null()
            && row["name"] != "manual"
            && row["name"] != "help"));
        assert!(!format!("{offline:?}").contains("private instructions"));
        registry.set_bundled_capability_gate("decision", std::sync::Arc::new(|| false));
        let loaded = |reg: &CommandRegistry, name: &str| {
            rows(reg, true)
                .into_iter()
                .find(|r| r["name"] == name)
                .unwrap_or_else(|| panic!("missing {name}"))["loaded"]
                .as_bool()
                .unwrap()
        };
        Profile::Chat.apply(&mut registry);
        assert!(loaded(&registry, "bot-brief"));
        assert!(loaded(&registry, "document-authoring"));
        assert!(!loaded(&registry, "simplify"));
        assert!(!loaded(&registry, "local-app"));
        assert!(!loaded(&registry, "legacy"));
        Profile::Code.apply(&mut registry);
        assert!(loaded(&registry, "local-app"));
        assert!(loaded(&registry, "simplify"));
        assert!(loaded(&registry, "legacy"));
        assert!(!loaded(&registry, "bot-brief"));
        Profile::Custom {
            enabled: vec!["bot-brief".into(), "simplify".into(), "decision".into()],
        }
        .apply(&mut registry);
        assert!(loaded(&registry, "bot-brief") && loaded(&registry, "simplify"));
        assert!(!loaded(&registry, "legacy") && !loaded(&registry, "decision"));
        Profile::Custom {
            enabled: Vec::new(),
        }
        .apply(&mut registry);
        assert!(rows(&registry, true)
            .iter()
            .all(|row| row["loaded"] == false));
    }
}
