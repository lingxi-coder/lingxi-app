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

fn catalog_skill(command: &SlashCommand) -> bool {
    // The desktop Skill loader maps Rust handlers and MCP slash prompts to
    // SkillCommandType::Other, even when the palette labels them as prompts.
    command.is_prompt()
        && command.is_enabled
        && matches!(
            command.kind,
            SlashCommandKind::Markdown { .. }
                | SlashCommandKind::Plugin { .. }
                | SlashCommandKind::Bundled { .. }
        )
}

fn source(command: &SlashCommand) -> &'static str {
    if command.loaded_from.as_deref() == Some("syncedSkills") {
        "account"
    } else {
        crate::router::command_source_string(command.source)
    }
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
    let source = source(command);
    if let Some(file) = project_file(command) {
        let digest = format!("{:x}", Sha256::digest(file.as_os_str().as_encoded_bytes()));
        format!("{source}/{digest:.24}/{name}")
    } else {
        format!("{source}/{name}")
    }
}

impl Profile {
    fn allows(&self, command: &SlashCommand) -> bool {
        if !catalog_skill(command) || command.disable_model_invocation {
            return false;
        }
        // Synced instructions require explicit, account-scoped opt-in. The
        // host supplies only the current owner's selected in-memory prompts.
        if source(command) == "account" {
            return matches!(self, Self::Custom { enabled } if command.name.string_at("")
                .is_some_and(|name| enabled.contains(&skill_id(command, name))));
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

fn builtin_registry() -> CommandRegistry {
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
    reg
}

async fn preview_registry(home: &Path, cwd: &Path) -> CommandRegistry {
    let mut reg = builtin_registry();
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
    register_host_skills(&mut reg);
    reg
}

fn register_host_skills(reg: &mut CommandRegistry) {
    harness_runtime::inline_visualization::register_skill(
        reg,
        &["Visualization".into(), "Bash".into()],
        "Bash",
    );
    harness_runtime::local_apps::register_skill(
        reg,
        &[local_app::TOOL_NAME.into(), "Bash".into()],
        Some("Bash"),
    );
    builtins::bundled::register_decision_skill(reg);
}

fn rows(registry: &CommandRegistry, live: bool) -> Vec<serde_json::Value> {
    registry
        .list_all()
        .into_iter()
        .filter(|c| catalog_skill(c))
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
                "source": source(command),
                "manualOnly": command.disable_model_invocation,
                "chat": in_template(command, ConversationMode::Chat),
                "code": in_template(command, ConversationMode::Code),
                "loaded": live.then(|| !command.disable_model_invocation && registry.session_skill_allowed(command)),
            }))
        })
        .collect()
}

pub(crate) fn catalog(registry: &CommandRegistry) -> String {
    serde_json::json!({"botSkills": rows(registry, true)}).to_string()
}

/// Host-only import sources beyond the owner's ordinary skills directory.
/// Discover installed plugins without running their hooks, MCP servers or tools.
/// Paths are consumed by BotContent and never form part of the renderer API.
pub async fn desktop_imports(home: &Path) -> anyhow::Result<String> {
    let mut imports = Vec::new();
    let mut commands = CommandRegistry::new();
    let managed = lingxi_core::host::live_sessions::managed_settings_dir();
    let user = dirs::home_dir().unwrap_or_else(|| home.to_owned());
    builtins::load_and_register_custom_commands(&mut commands, &user, home, &managed, &user).await;
    for cmd in commands.list_all() {
        let SlashCommandKind::Markdown { file_path, .. } = &cmd.kind else {
            continue;
        };
        if source(cmd) == "user"
            && catalog_skill(cmd)
            && file_path.starts_with(home.join("commands"))
        {
            imports.push(serde_json::json!({
                "source":"command", "path":file_path, "name":cmd.name.string_at(""),
                "description":cmd.description.string_at(""), "manualOnly":cmd.disable_model_invocation,
            }));
        }
    }
    let enabled = lingxi_core::settings::loader::read_settings_file(&home.join("settings.json"))
        .map_err(|_| anyhow::anyhow!("Desktop skill settings unavailable"))?
        .and_then(|settings| settings.enabled_plugins)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|(id, value)| value.as_bool().map(|active| (id, active)))
        .collect::<BTreeMap<_, _>>();
    if !enabled.is_empty() {
        let context = plugin::PluginDiscoveryContext::new(user.clone(), user, Default::default());
        let root = home.join("plugins");
        let plugins = plugin::discover_enabled_plugins(&root, &enabled, &context).await;
        for (_, manifest, directory) in plugins {
            for entry in &manifest.components.skills {
                let path = directory.join(&entry.path);
                if !path.starts_with(&root) || !path.ends_with("SKILL.md") {
                    continue;
                }
                let Ok(markdown) = tokio::fs::read_to_string(&path).await else {
                    continue;
                };
                let Ok(skill) = skill::parse_skill_markdown(
                    &markdown,
                    path.clone(),
                    skill::SkillSource::Plugin,
                    skill::LoadedFrom::Plugin,
                ) else {
                    continue;
                };
                // A directory-format skill may omit the frontmatter name.
                let name = if skill.name.trim().is_empty() {
                    let Some(folder) = path
                        .parent()
                        .and_then(Path::file_name)
                        .and_then(|s| s.to_str())
                    else {
                        continue;
                    };
                    folder
                } else {
                    skill.name.trim()
                };
                imports.push(serde_json::json!({
                    "source":"plugin", "path":path, "name":format!("{}:{name}", manifest.name),
                    "description":skill.description.string_at(""), "manualOnly":skill.frontmatter.disable_model_invocation,
                }));
            }
        }
    }
    // A user command may shadow /brief on Desktop. A skill with that same
    // name would instead be skipped by the skill loader on the Bot.
    let mut builtins = builtin_registry();
    register_host_skills(&mut builtins);
    let reserved = builtins
        .list_all()
        .into_iter()
        .flat_map(|cmd| std::iter::once(&cmd.name).chain(cmd.aliases.iter()))
        .filter_map(|name| name.string_at(""))
        .collect::<Vec<_>>();
    Ok(serde_json::json!({ "imports": imports, "reserved": reserved }).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn synced_skills_require_an_explicit_bot_selection() {
        let mut registry = CommandRegistry::new();
        registry.allow_account_skills();
        registry
            .replace_account_skills(
                r#"[{"name":"brief","description":"Summarize","body":"private body"}]"#,
            )
            .unwrap();
        let id = "account/lingxi-skills:brief";
        for (profile, expected) in [
            (Profile::Chat, false),
            (Profile::Code, false),
            (
                Profile::Custom {
                    enabled: HashSet::from([id.to_owned()]),
                },
                true,
            ),
        ] {
            profile.apply(&mut registry);
            let row = &rows(&registry, true)[0];
            assert_eq!(row["id"], id);
            assert_eq!(row["loaded"], expected);
            assert!(!row.to_string().contains("private body"));
        }
        registry.replace_account_skills("[]").unwrap();
        assert!(rows(&registry, true).is_empty());
    }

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
        assert!(offline
            .iter()
            .all(|row| row["loaded"].is_null() && row["name"] != "help"));
        assert!(offline
            .iter()
            .any(|row| row["name"] == "manual" && row["manualOnly"] == true));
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
        assert!(!loaded(&registry, "manual"));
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
