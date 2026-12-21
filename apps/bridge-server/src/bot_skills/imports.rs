//! Enumerate importable prompts with the same command factories and plugin
//! discovery as Desktop. No plugin is activated by opening the settings panel.
use super::{catalog_skill, description, in_template, source};
use anyhow::{ensure, Context, Result};
use command_api::{builtins, CommandRegistry, CommandSource, SlashCommand, SlashCommandKind};
use lingxi_core::host::session_context::ConversationMode;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

mod resources;

fn metadata(command: &SlashCommand, origin: &str, name: &str) -> Value {
    json!({
        "source": origin, "name": name,
        "description": description(command),
        "manualOnly": command.disable_model_invocation,
        "chat": in_template(command, ConversationMode::Chat),
        "code": in_template(command, ConversationMode::Code),
    })
}

async fn personal_imports(home: &Path, user: &Path) -> Vec<Value> {
    let managed = lingxi_core::host::live_sessions::managed_settings_dir();
    let mut registry = CommandRegistry::new();
    builtins::load_and_register_custom_commands(&mut registry, user, home, &managed, user).await;
    let mut imports = Vec::new();
    for cmd in registry.list_all() {
        let SlashCommandKind::Markdown { file_path, .. } = &cmd.kind else {
            continue;
        };
        if source(cmd) == "user"
            && catalog_skill(cmd)
            && file_path.starts_with(home.join("commands"))
        {
            let mut row = metadata(cmd, "command", cmd.name.string_at("").unwrap_or_default());
            row["path"] = json!(file_path);
            imports.push(row);
        }
    }
    // Keep the original identity even when the destination must be renamed
    // to avoid a builtin. Only the Bot's new folder name needs a portable slug.
    for file in
        command_api::load_skill_markdown_files_with_roots(user, home, Some(&managed), user, &[])
            .await
    {
        let cmd = command_api::build_skill_command(&file, file.source);
        if source(&cmd) == "user"
            && catalog_skill(&cmd)
            && file.file_path.starts_with(home.join("skills"))
        {
            let mut row = metadata(&cmd, "personal", cmd.name.string_at("").unwrap_or_default());
            row["path"] = json!(file.file_path);
            imports.push(row);
        }
    }
    imports
}

/// A save gets its inventory and exports from one discovery session. Archive
/// paths are valid only for the lifetime of that session.
pub async fn desktop_imports(
    home: &Path,
    scope: Option<&str>,
    batch: Option<(&[String], &Path)>,
) -> Result<String> {
    if let Some((keys, destination)) = batch {
        ensure!(
            !keys.is_empty()
                && keys.iter().all(|key| key.len() == 72
                    && key.starts_with("desktop:")
                    && key[8..].bytes().all(|b| b.is_ascii_hexdigit())),
            "Invalid import keys"
        );
        ensure!(
            destination.read_dir()?.next().is_none(),
            "Expected an empty staging directory"
        );
    }
    let builtins = harness_runtime::desktop::desktop_reserved_commands();
    let reserved = builtins
        .list_all()
        .into_iter()
        .flat_map(|cmd| std::iter::once(&cmd.name).chain(cmd.aliases.iter()))
        .filter_map(|name| name.string_at(""))
        .collect::<Vec<_>>();
    let user = dirs::home_dir().unwrap_or_else(|| home.to_owned());
    let mut imports = if scope == Some("--reserved") {
        Vec::new()
    } else {
        personal_imports(home, &user).await
    };
    let mut plugins_unavailable = false;
    if scope.is_none() {
        match plugin_prompts(home, batch).await {
            Ok(rows) => imports.extend(rows),
            Err(error) if batch.is_some() => return Err(error),
            Err(_) => plugins_unavailable = true,
        }
    }
    Ok(json!({ "imports": imports, "reserved": reserved, "pluginsUnavailable": plugins_unavailable }).to_string())
}

async fn plugin_prompts(home: &Path, batch: Option<(&[String], &Path)>) -> Result<Vec<Value>> {
    let mut wanted = batch
        .map(|(keys, _)| keys.iter().map(String::as_str).collect::<BTreeSet<_>>())
        .unwrap_or_default();
    let enabled = lingxi_core::settings::loader::read_settings_file(&home.join("settings.json"))
        .map_err(|_| anyhow::anyhow!("Desktop plugin settings unavailable"))?
        .and_then(|settings| settings.enabled_plugins)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|(id, value)| value.as_bool().map(|active| (id, active)))
        .collect::<BTreeMap<_, _>>();
    let user = dirs::home_dir().unwrap_or_else(|| home.to_owned());
    let context = plugin::PluginDiscoveryContext::new(user.clone(), user, Default::default());
    let plugins =
        plugin::discover_effective_plugins(&home.join("plugins"), &enabled, &context).await;
    let mut rows = Vec::new();
    for (_, manifest, root) in plugins {
        let mut prompts = Vec::new();
        let components = &manifest.components;
        for (entries, command) in [(&components.commands, true), (&components.skills, false)] {
            for entry in entries {
                if let Some(prompt) = plugin_prompt(&root, entry, command).await {
                    prompts.push(prompt);
                }
            }
        }
        for prompt in &prompts {
            let name = format!("{}:{}", manifest.name, prompt.name);
            let relative = prompt.path.strip_prefix(&root)?;
            // Archive extraction roots are random, and distinct plugins can
            // contain the same relative path. Include the prompt and version.
            let identity =
                serde_json::to_vec(&(&name, &manifest.version, relative, prompt.command))?;
            let key = format!("desktop:{:x}", Sha256::digest(identity));
            let mut row = metadata(&prompt.base, "plugin", &name);
            row["key"] = json!(key);
            if batch.is_none() || wanted.remove(key.as_str()) {
                let dependencies = prompts
                    .iter()
                    .filter(|p| !p.command && p.path != prompt.path)
                    .map(|p| p.name.as_str());
                let plan = resources::plan(
                    &root,
                    &prompt.path,
                    &prompt.raw,
                    &manifest.name,
                    dependencies,
                );
                row["requiresPlugin"] = json!(plan.is_err());
                if let Some((_, stage)) = batch {
                    let destination = stage.join(&key[8..]);
                    std::fs::create_dir(&destination)?;
                    plan.context("This skill needs its original plugin")?
                        .write(&destination)?;
                }
            }
            rows.push(row);
        }
    }
    // A desktop key may also identify a personal skill or a legacy command.
    // The host verifies every selection against this same returned inventory.
    Ok(rows)
}

struct PluginPrompt {
    name: String,
    path: PathBuf,
    command: bool,
    raw: String,
    base: SlashCommand,
}

async fn plugin_prompt(
    root: &Path,
    entry: &plugin::ComponentPath,
    command: bool,
) -> Option<PluginPrompt> {
    let path = root.join(&entry.path);
    resources::regular_file(root, path.strip_prefix(root).ok()?).ok()?;
    let raw = tokio::fs::read_to_string(&path).await.ok()?;
    let (name, base) = if command {
        let commands = entry
            .metadata
            .as_ref()
            .and_then(|m| m.get("root"))
            .and_then(Value::as_str)
            .map(PathBuf::from)
            .unwrap_or_else(|| root.join("commands"));
        let file = command_api::parse_command_markdown(
            &raw,
            path.clone(),
            commands,
            CommandSource::Plugin,
        );
        let base = command_api::build_markdown_command(&file, CommandSource::Plugin);
        (base.name.string_at("")?.to_owned(), base)
    } else {
        let parsed = skill::parse_skill_markdown(
            &raw,
            path.clone(),
            skill::SkillSource::Plugin,
            skill::LoadedFrom::Plugin,
        )
        .ok()?;
        let folder = path.parent()?;
        let name = if parsed.name.trim().is_empty() {
            folder.file_name()?.to_str()?.to_owned()
        } else {
            parsed.name
        };
        let file = command_api::parse_skill_command_markdown(
            &raw,
            path.clone(),
            folder.to_owned(),
            CommandSource::Plugin,
        );
        (
            name,
            command_api::build_skill_command(&file, CommandSource::Plugin),
        )
    };
    catalog_skill(&base).then_some(PluginPrompt {
        name,
        path,
        command,
        raw,
        base,
    })
}
