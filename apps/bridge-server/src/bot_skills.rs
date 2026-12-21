//! Bot skill templates and the model-facing state of a running Bot.
//! A template selects skills only. It never changes the transcript's conversation mode.
use command_api::{builtins, CommandRegistry, CommandSource, SlashCommand, SlashCommandKind};
use harness_runtime::desktop::mode_allows_skill;
use lingxi_core::host::session_context::ConversationMode;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

#[derive(Debug, Deserialize)]
#[serde(tag = "mode", rename_all = "lowercase", deny_unknown_fields)]
pub enum Profile {
    Chat,
    Code,
    Custom { enabled: HashSet<String> },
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

fn in_template(command: &SlashCommand, mode: ConversationMode) -> bool {
    mode_allows_skill(mode, command.loaded_from.as_deref())
}

// Use the resolved disk source, not the order of open chats. No absolute
// paths leave the bridge or need to be stored in bot.json.
fn project_file(command: &SlashCommand) -> Option<&Path> {
    match &command.kind {
        SlashCommandKind::Markdown { file_path, .. }
            if matches!(
                crate::router::command_source_string(command.source),
                "project" | "local"
            ) =>
        {
            Some(file_path)
        }
        _ => None,
    }
}

fn skill_id(command: &SlashCommand, name: &str) -> String {
    let source = crate::router::command_source_string(command.source);
    if let Some(file) = project_file(command) {
        let digest = format!("{:x}", Sha256::digest(file.as_os_str().as_encoded_bytes()));
        format!("{source}/{digest:.24}/{name}")
    } else {
        format!("{source}/{name}")
    }
}

impl Profile {
    fn allows(&self, command: &SlashCommand) -> bool {
        if !eligible(command) {
            return false;
        }
        match self {
            Self::Chat => in_template(command, ConversationMode::Chat),
            Self::Code => in_template(command, ConversationMode::Code),
            Self::Custom { enabled } => command.name.string_at("").is_some_and(|name| {
                // Older Bot records used exact command names. New selections
                // always carry the source and, for project skills, file identity.
                enabled.contains(&skill_id(command, name))
                    || (!name.contains('/') && enabled.contains(name))
            }),
        }
    }

    pub(crate) fn apply(self, registry: &mut CommandRegistry) {
        registry.set_session_skill_filter(move |command| self.allows(command));
        // Replace the temporary deny-all used during Bot assembly. The
        // native allowlist's alias/suffix expansion is not a Bot selection.
        registry.set_session_skill_allowlist(None);
    }
}

/// Resolve each workspace as its own session would. Passing every folder as
/// an extra root of a single registry would shadow same-named project skills.
pub async fn preview(home: &Path, cwd: &Path, folders: &[PathBuf]) -> String {
    let mut skills = BTreeMap::new();
    for root in std::iter::once(cwd).chain(folders.iter().map(PathBuf::as_path)) {
        let registry = preview_registry(home, root).await;
        for row in rows(&registry, false) {
            skills
                .entry(row["id"].as_str().unwrap().to_owned())
                .or_insert(row);
        }
    }
    serde_json::json!({"botSkills": skills.into_values().collect::<Vec<_>>()}).to_string()
}

async fn preview_registry(home: &Path, cwd: &Path) -> CommandRegistry {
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
    reg.register_command(command_api::build_skill_command(
        &media,
        CommandSource::Bundled,
    ));
    let managed = lingxi_core::host::live_sessions::managed_settings_dir();
    let user = dirs::home_dir().unwrap_or_else(|| home.to_owned());
    builtins::load_and_register_custom_commands(&mut reg, cwd, home, &managed, &user).await;
    builtins::load_and_register_skill_commands_with_roots(
        &mut reg,
        cwd,
        home,
        Some(&managed),
        &user,
        &[],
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

fn rows(registry: &CommandRegistry, live: bool) -> Vec<serde_json::Value> {
    registry
        .list_all()
        .into_iter()
        .filter(|c| eligible(c))
        .filter_map(|command| {
            let name = command.name.string_at("")?;
            let project = project_file(command)
                .and_then(|file| {
                    file.ancestors()
                        .find(|p| p.file_name().is_some_and(|s| s == branding::DOT_DIR))
                })
                .and_then(Path::parent)
                .and_then(Path::file_name)
                .and_then(|name| name.to_str());
            Some(serde_json::json!({
                "id": skill_id(command, name),
                "name": name,
                "workspace": project,
                "description": command.description.string_at("").unwrap_or_default(),
                "source": crate::router::command_source_string(command.source),
                "chat": in_template(command, ConversationMode::Chat),
                "code": in_template(command, ConversationMode::Code),
                "loaded": live.then(|| registry.session_skill_allowed(command)),
            }))
        })
        .collect()
}

pub(crate) fn catalog(registry: &CommandRegistry) -> String {
    serde_json::json!({"botSkills": rows(registry, true)}).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bot_skills_policy_tracks_reregistration_and_late_commands() {
        let mut registry = CommandRegistry::new();
        builtins::register_bundled_skills(&mut registry, true);
        let mut scoped = registry.resolve(&"simplify".into()).unwrap().clone();
        scoped.name = "project:simplify".into();
        registry.register_command(scoped.clone());
        Profile::Custom {
            enabled: HashSet::from(["bundled/simplify".into()]),
        }
        .apply(&mut registry);
        for name in ["project:simplify", "new:simplify"] {
            scoped.name = name.into();
            registry.register_command(scoped.clone());
            let command = registry.resolve(&name.into()).unwrap();
            assert!(registry.execution_allowed(command));
            assert!(!registry.session_skill_allowed(command));
        }
        assert!(registry.session_skill_allowed(registry.resolve(&"simplify".into()).unwrap()));
        Profile::Code.apply(&mut registry);
        scoped.name = "late".into();
        registry.register_command(scoped);
        assert!(registry.session_skill_allowed(registry.resolve(&"late".into()).unwrap()));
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
        let mut registry = preview_registry(&home, &cwd).await;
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
        assert!(loaded(&registry, "simplify"));
        assert!(!loaded(&registry, "local-app"));
        assert!(loaded(&registry, "legacy"));
        Profile::Code.apply(&mut registry);
        assert!(loaded(&registry, "local-app"));
        assert!(loaded(&registry, "simplify"));
        assert!(loaded(&registry, "legacy"));
        assert!(loaded(&registry, "bot-brief"));
        Profile::Custom {
            enabled: HashSet::from([
                "user/bot-brief".into(),
                "bundled/simplify".into(),
                "bundled/decision".into(),
            ]),
        }
        .apply(&mut registry);
        assert!(loaded(&registry, "bot-brief") && loaded(&registry, "simplify"));
        assert!(!loaded(&registry, "legacy") && !loaded(&registry, "decision"));
        Profile::Custom {
            enabled: HashSet::new(),
        }
        .apply(&mut registry);
        assert!(rows(&registry, true)
            .iter()
            .all(|row| row["loaded"] == false));
    }
}
