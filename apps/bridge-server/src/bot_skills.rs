//! Bot skill templates and the model-facing state of a running Bot.
//! A template selects skills only. It never changes the transcript's conversation mode.
use command_api::{CommandRegistry, SlashCommand, SlashCommandKind};
#[cfg(test)]
use harness_runtime::desktop::desktop_skill_preview;
use harness_runtime::desktop::{mode_allows_skill, skill_tool_supports, DesktopSkillPreviewBatch};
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
    // Desktop's model listing includes native prompt handlers too. A dispatch
    // implementation (Builtin, Markdown, Plugin...) is not a mode policy.
    command.is_prompt()
        && command.is_enabled
        && (crate::INTERNAL_DESKTOP
            || !command.name.string_at("").is_some_and(|name| {
                name.split(':')
                    .any(|part| matches!(part, "local-app" | "local-app-builder"))
            }))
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
    if !matches!(source(command), "project" | "local") {
        return None;
    }
    match &command.kind {
        SlashCommandKind::Markdown { file_path, .. } => Some(file_path),
        SlashCommandKind::Bundled {
            prompt_fn: Some(prompt),
            ..
        } => prompt.source_path(),
        _ => None,
    }
}

// Markdown's inferred description may contain the entire prompt. The Bot
// settings API is metadata only, including for importable plugin commands.
fn description(command: &SlashCommand) -> &str {
    if !command.has_user_specified_description
        && matches!(
            command.kind,
            SlashCommandKind::Markdown { .. } | SlashCommandKind::Plugin { .. }
        )
    {
        return "";
    }
    command.description.string_at("").unwrap_or_default()
}

fn path_key(path: &Path) -> String {
    let digest = format!("{:x}", Sha256::digest(path.as_os_str().as_encoded_bytes()));
    digest[..24].to_owned()
}

fn skill_id(command: &SlashCommand, name: &str) -> Option<String> {
    let source = source(command);
    // A plugin can register both a directory skill and a command under
    // the same name. Preview and live registration both retain the skill root.
    if source == "plugin" {
        let kind = if command.skill_root.is_some() {
            "plugin-skill"
        } else {
            "plugin-command"
        };
        return Some(format!("{kind}/{name}"));
    }
    // Never let an enabled Bot copy silently select a shadowed command.
    if source == "user" && command.loaded_from.as_deref() == Some("commands_DEPRECATED") {
        return Some(format!("user-command/{name}"));
    }
    if matches!(source, "project" | "local") {
        // A workspace entry without a physical source has no stable grant.
        let file = project_file(command)?;
        // Qualification changes as directories are discovered. A disk
        // command's identity is its own file and original command name.
        let original = command
            .unqualified_name
            .as_ref()
            .and_then(|n| n.string_at(""))
            .unwrap_or(name);
        Some(format!("{source}/{}/{original}", path_key(file)))
    } else {
        Some(format!("{source}/{name}"))
    }
}

impl Profile {
    pub(crate) fn allows(&self, command: &SlashCommand) -> bool {
        if !catalog_skill(command) || command.disable_model_invocation {
            return false;
        }
        match self {
            // Synced instructions always require an explicit account selection.
            Self::Chat => {
                source(command) != "account" && in_template(command, ConversationMode::Chat)
            }
            Self::Code => {
                source(command) != "account" && in_template(command, ConversationMode::Code)
            }
            Self::Custom { enabled } => command
                .name
                .string_at("")
                .and_then(|name| skill_id(command, name))
                .is_some_and(|id| enabled.contains(&id)),
        }
    }

    pub(crate) fn apply(self, registry: &mut CommandRegistry) {
        registry.set_session_skill_filter(move |command| self.allows(command));
        // Use exact Bot selections without native allowlist suffix expansion.
        registry.set_session_skill_allowlist(None);
    }
}

/// Resolve each workspace as its own session would. Passing every folder as
/// an extra root of a single registry would shadow same-named project skills.
pub async fn preview(home: &Path, cwd: &Path, folders: &[PathBuf]) -> anyhow::Result<String> {
    let mut skills = BTreeMap::new();
    let batch = DesktopSkillPreviewBatch::for_bot();
    let mut plugins = imports::PreviewPlugins::default();
    let mut reserved = std::collections::BTreeSet::new();
    let mut managed_only = false;
    let mut incomplete = false;
    use futures_util::StreamExt;
    let mut seen = HashSet::new();
    let roots = std::iter::once(cwd)
        .chain(folders.iter().map(PathBuf::as_path))
        .filter(|root| seen.insert(*root));
    // Bound concurrent filesystem work and preserve binding order for collisions.
    let mut workspaces =
        futures_util::stream::iter(roots.map(|root| batch.sources(home, root))).buffered(4);
    while let Some(result) = workspaces.next().await {
        let mut sources = result?;
        managed_only |= sources.managed_only;
        incomplete |= sources.incomplete;
        incomplete |= !imports::preview_plugins(&mut sources, &mut plugins).await;
        for cmd in sources.registry.list_all() {
            if source(cmd) == "user" {
                reserved.extend(
                    std::iter::once(&cmd.name)
                        .chain(&cmd.aliases)
                        .filter_map(|n| n.string_at("").map(str::to_owned)),
                );
            }
        }
        // The Runtime resolves collisions before exposing its registry. Keep
        // that ordering and flag a newly bound project with a hidden namesake.
        let project_names = sources.project_names;
        for row in rows(&sources.registry, false) {
            let current = skills
                .entry(row["id"].as_str().unwrap().to_owned())
                .or_insert(row);
            if current["source"] == "user"
                && current["id"]
                    .as_str()
                    .is_some_and(|id| id.starts_with("user/"))
                && current["name"]
                    .as_str()
                    .is_some_and(|name| project_names.contains(name))
            {
                current["shadowsProject"] = true.into();
            }
        }
    }
    Ok(
        serde_json::json!({"botSkills": skills.into_values().collect::<Vec<_>>(),
        "managedOnly": managed_only, "incomplete": incomplete, "reserved": reserved})
        .to_string(),
    )
}

fn rows(registry: &CommandRegistry, live: bool) -> Vec<serde_json::Value> {
    workspace_rows(registry, live, None)
}

fn workspace_rows(
    registry: &CommandRegistry,
    live: bool,
    bound: Option<&Path>,
) -> Vec<serde_json::Value> {
    registry
        .list_all()
        .into_iter()
        .filter(|c| catalog_skill(c))
        .filter_map(|command| {
            let name = command.name.string_at("")?;
            let id = skill_id(command, name)?;
            let project = project_file(command)
                .and_then(|file| {
                    file.ancestors()
                        .find(|p| p.file_name().is_some_and(|s| s == branding::DOT_DIR))
                })
                .and_then(Path::parent);
            Some(serde_json::json!({
                "id": id,
                "name": name,
                "workspace": project.and_then(Path::file_name).and_then(|name| name.to_str()),
                "workspaceKey": project.map(path_key),
                "workspaceRootKey": bound.filter(|base| project.is_some_and(|p| p.starts_with(base))).map(path_key),
                "workspaceRelative": bound.and_then(|base| project?.strip_prefix(base).ok()?.to_str()),
                "description": description(command),
                "commandOnly": !skill_tool_supports(command),
                "conditional": command.paths.is_some(),
                "source": source(command),
                "manualOnly": command.disable_model_invocation,
                "chat": in_template(command, ConversationMode::Chat),
                "code": in_template(command, ConversationMode::Code),
                "loaded": live.then(|| !command.disable_model_invocation && registry.session_skill_allowed(command)),
            }))
        })
        .collect()
}

pub(crate) fn catalog(
    registry: &CommandRegistry,
    listing: Option<&orchestrator::prompt::skill_listing::SkillListingSnapshot>,
    request_id: Option<&str>,
    bound: Option<&Path>,
) -> String {
    let mut entries = workspace_rows(registry, true, bound);
    let names = listing
        .into_iter()
        .flat_map(|snapshot| &snapshot.entries)
        .filter_map(|entry| Some((entry.name.string_at("")?, entry.is_name_only)))
        .collect::<BTreeMap<_, _>>();
    for row in &mut entries {
        let visible = row["name"]
            .as_str()
            .and_then(|name| names.get(name))
            .copied();
        if listing.is_some() {
            row["listed"] = visible.is_some().into();
            row["nameOnly"] = visible.unwrap_or(false).into();
        } else {
            row["listingUnknown"] = true.into();
        }
    }
    serde_json::json!({"botSkills": entries, "incomplete": listing.is_none(), "requestId": request_id,
        "launchBase": std::env::var("LINGXI_BOT_LAUNCH_BASE").ok()}).to_string()
}

mod imports;
pub use imports::desktop_imports;

#[cfg(test)]
mod tests {
    use super::*;
    use command_api::builtins;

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
    fn missing_snapshot_does_not_claim_a_loaded_skill_was_hidden() {
        let mut registry = CommandRegistry::new();
        builtins::register_bundled_skills(&mut registry, true);
        let value: serde_json::Value =
            serde_json::from_str(&catalog(&registry, None, None, None)).unwrap();
        assert_eq!(value["incomplete"], true);
        let row = value["botSkills"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["name"] == "simplify")
            .unwrap();
        assert_eq!(row["loaded"], true);
        assert_eq!(row["listingUnknown"], true);
        assert!(row.get("listed").is_none());
    }

    #[tokio::test]
    async fn custom_skill_grants_only_match_the_current_physical_source() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        let cwd = dir.path().join("repo");
        let folder = cwd.join(branding::DOT_DIR).join("skills").join("daily");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(
            folder.join("SKILL.md"),
            "---\nname: daily\ndescription: Daily report\n---\nWrite a report",
        )
        .unwrap();
        let registry = desktop_skill_preview(&home, &cwd).await.unwrap();
        let mut command = registry.resolve(&"daily".into()).unwrap().clone();
        let file_key = path_key(project_file(&command).unwrap());
        let grant = |id: String| Profile::Custom {
            enabled: HashSet::from([id]),
        };
        command.name = "packages:web:daily".into();
        command.unqualified_name = Some("daily".into());
        assert!(grant(format!("project/{file_key}/daily")).allows(&command));
        for stale in [
            "daily".to_owned(),
            "packages:web:daily".to_owned(),
            "project/daily".to_owned(),
            format!("project/{file_key}/packages:web:daily"),
            format!("project/{file_key}/packages/web:daily"),
            format!("project/{}/daily", path_key(&home)),
        ] {
            assert!(!grant(stale).allows(&command));
        }
        let mut plugin = command.clone();
        plugin.source = command_api::CommandSource::Plugin;
        plugin.skill_root = Some(folder);
        let skill = grant("plugin-skill/packages:web:daily".into());
        let markdown = grant("plugin-command/packages:web:daily".into());
        let untyped = grant("plugin/packages:web:daily".into());
        assert!(skill.allows(&plugin));
        assert!(!markdown.allows(&plugin));
        assert!(!untyped.allows(&plugin));
        assert!(!grant("plugin-skill/daily".into()).allows(&plugin));
        plugin.skill_root = None;
        assert!(markdown.allows(&plugin));
        assert!(!skill.allows(&plugin));
        assert!(!untyped.allows(&plugin));
        command.disable_model_invocation = true;
        assert!(!grant(format!("project/{file_key}/daily")).allows(&command));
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
            ("ordinary", ""),
            ("manual", "disable-model-invocation: true"),
        ] {
            let path = home.join("skills").join(name);
            std::fs::create_dir_all(&path).unwrap();
            let markdown = format!(
                "---\nname: {name}\ndescription: Test {name}\n{extra}\n---\nprivate instructions"
            );
            std::fs::write(path.join("SKILL.md"), markdown).unwrap();
        }
        let mut registry = desktop_skill_preview(&home, &cwd).await.unwrap();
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
        assert!(loaded(&registry, "init"));
        assert!(loaded(&registry, "statusline"));
        assert!(!loaded(&registry, "manual"));
        assert!(loaded(&registry, "bot-brief"));
        assert!(loaded(&registry, "document-authoring"));
        assert!(loaded(&registry, "simplify"));
        if crate::INTERNAL_DESKTOP {
            assert!(!loaded(&registry, "local-app"));
        } else {
            assert!(!offline.iter().any(|row| row["name"] == "local-app"));
        }
        assert!(loaded(&registry, "ordinary"));
        Profile::Code.apply(&mut registry);
        if crate::INTERNAL_DESKTOP {
            assert!(loaded(&registry, "local-app"));
        } else {
            assert!(!rows(&registry, true)
                .iter()
                .any(|row| row["name"] == "local-app"));
        }
        assert!(loaded(&registry, "simplify"));
        assert!(loaded(&registry, "ordinary"));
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
        assert!(!loaded(&registry, "ordinary") && !loaded(&registry, "decision"));
        Profile::Custom {
            enabled: HashSet::new(),
        }
        .apply(&mut registry);
        assert!(rows(&registry, true)
            .iter()
            .all(|row| row["loaded"] == false));
    }
}
