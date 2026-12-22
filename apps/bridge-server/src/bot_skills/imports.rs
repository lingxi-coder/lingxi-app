//! Enumerate importable prompts with the same command factories and plugin
//! discovery as Desktop. No plugin is activated by opening the settings panel.
use super::{catalog_skill, description, in_template, source};
use anyhow::{ensure, Context, Result};
use command_api::{builtins, CommandRegistry, CommandSource, SlashCommand, SlashCommandKind};
use lingxi_core::host::session_context::ConversationMode;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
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
        .flat_map(|cmd| std::iter::once(cmd.name.clone()).chain(builtins.aliases_for(&cmd.name)))
        .filter_map(|name| name.string_at("").map(str::to_owned))
        .collect::<BTreeSet<_>>();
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
    // Startup tolerates malformed user settings by falling back to defaults.
    // The editor must instead flag a partial inventory while preserving
    // independent personal imports and new skill creation.
    lingxi_core::settings::loader::read_settings_file(&home.join("settings.json"))
        .map_err(|_| anyhow::anyhow!("Desktop plugin settings unavailable"))?;
    // Use the same read-only plugin discovery and validated workflows as
    // Bot preview. Scripts cannot be converted to standalone Markdown.
    let user = dirs::home_dir().unwrap_or_else(|| home.to_owned());
    let sources = harness_runtime::desktop::desktop_skill_sources(home, &user).await?;
    let mut rows = Vec::new();
    if batch.is_none() {
        for cmd in sources.registry.list_all() {
            if cmd.native_slash_kind != Some(command_api::NativeSlashKind::Workflow)
                || !matches!(source(cmd), "user" | "plugin")
                || !catalog_skill(cmd)
            {
                continue;
            }
            let Some(name) = cmd.name.string_at("") else {
                continue;
            };
            let mut row = metadata(cmd, "workflow", name);
            row["key"] = json!(format!(
                "desktop:{:x}",
                Sha256::digest(format!("workflow/{name}"))
            ));
            row["requiresPlugin"] = json!(true);
            rows.push(row);
        }
    }
    for (_, manifest, root) in &sources.plugins {
        let (prompts, _) = read_prompts(manifest, root).await;
        for prompt in &prompts {
            let name = format!("{}:{}", manifest.name, prompt.name);
            let relative = prompt.path.strip_prefix(root)?;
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
                    root,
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
    plugin_name: &str,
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
        let name = plugin::manager::plugin_skill_name(&parsed.name, &path, root, plugin_name)?;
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

async fn read_prompts(manifest: &plugin::PluginManifest, root: &Path) -> (Vec<PluginPrompt>, bool) {
    let mut prompts = Vec::new();
    let mut complete = true;
    let parts = &manifest.components;
    for (entries, command) in [(&parts.commands, true), (&parts.skills, false)] {
        for entry in entries {
            if let Some(prompt) = plugin_prompt(&manifest.name, root, entry, command).await {
                prompts.push(prompt);
            } else {
                complete = false;
            }
        }
    }
    (prompts, complete)
}

/// Shared only during one preview. Each registry still admits its own plugin set.
pub(super) type PreviewPlugins =
    std::collections::HashMap<(PathBuf, String), (Vec<SlashCommand>, bool)>;

/// Preview the Bot's own plugins, independent of the owner's import list.
pub(super) async fn preview_plugins(
    sources: &mut harness_runtime::desktop::DesktopSkillSources,
    cache: &mut PreviewPlugins,
) -> bool {
    let mut complete = true;
    for (id, manifest, root) in &sources.plugins {
        let key = (root.clone(), manifest.name.clone());
        if let Some((commands, ok)) = cache.get(&key) {
            complete &= *ok;
            sources
                .registry
                .register_plugin_commands(*id, commands.clone());
            continue;
        }
        let (prompts, ok) = read_prompts(manifest, root).await;
        complete &= ok;
        let commands: Vec<_> = prompts
            .into_iter()
            .map(|prompt| {
                let mut cmd = prompt.base;
                let full = format!("{}:{}", manifest.name, prompt.name);
                let canonical = command_api::markdown_loader::bounded_command_name(full.clone());
                cmd.unqualified_name = (canonical != full).then(|| full.into());
                cmd.name = canonical.into();
                cmd.loaded_from = Some("plugin".into());
                cmd.plugin_name = Some(manifest.name.as_str().into());
                cmd
            })
            .collect();
        cache.insert(key, (commands.clone(), ok));
        sources.registry.register_plugin_commands(*id, commands);
    }
    complete
}
