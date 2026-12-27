//! Read-only projection of installed records for `plugin list`.
use configuration_admin::plugin_install::{confined_cache_record_path, confined_plugin_data_path};
use configuration_admin::plugin_settings::{scope_path, WritableScope};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fmt::Write as _;
use std::path::Path;

use super::{display, resolve_safe_path};

type Object = Map<String, Value>;

/// Unlike the live registry, a listing must preserve unexpanded placeholders
/// and must never start servers, run helpers, resolve secrets or unpack MCPBs.
fn declared_server(raw: &Value) -> Option<Value> {
    if !mcp::server_entry_shape_is_valid(raw) {
        return None;
    }
    let kind = raw.get("type").and_then(Value::as_str).unwrap_or("stdio");
    let fields: &[&str] = match kind {
        "stdio" => &["type", "command", "args", "env"],
        "http" | "sse" | "streamable-http" => &["type", "url", "headers", "headersHelper", "oauth"],
        "ws" => &["type", "url", "headers", "headersHelper"],
        _ => return None,
    };
    let mut result = Object::new();
    for &key in fields {
        if let Some(value) = raw.get(key) {
            if key == "oauth" {
                // Only the public client settings belong in the report.
                let mut oauth = Object::new();
                for field in [
                    "clientId",
                    "callbackPort",
                    "authServerMetadataUrl",
                    "scopes",
                    "xaa",
                ] {
                    if let Some(field_value) = value.get(field) {
                        let field_value = if field == "authServerMetadataUrl" {
                            Value::from(display::endpoint(field_value.as_str().unwrap_or_default()))
                        } else {
                            field_value.clone()
                        };
                        oauth.insert(field.into(), field_value);
                    }
                }
                result.insert(key.into(), Value::Object(oauth));
            } else {
                let shown = match key {
                    "headers" | "env" => display::variables(value),
                    "url" => Value::from(display::endpoint(value.as_str().unwrap_or_default())),
                    "args" => display::args(value),
                    "headersHelper" | "command" => {
                        Value::from(display::command(value.as_str().unwrap_or_default()))
                    }
                    _ => value.clone(),
                };
                result.insert(key.into(), shown);
            }
        } else if key == "args" {
            result.insert(key.into(), json!([]));
        }
    }
    for key in [
        "timeout",
        "alwaysLoad",
        "bareElicitationCapability",
        "discoveryCache",
        "role",
    ] {
        if key == "discoveryCache"
            && !mcp::json_config::discovery_cache_is_schema_key_for(Some(kind))
        {
            continue;
        }
        if let Some(value) = raw.get(key) {
            if key != "role" || value == "comms" {
                result.insert(key.into(), value.clone());
            }
        }
    }
    Some(Value::Object(result))
}

fn read_json(root: &Path, path: &Path) -> Option<Value> {
    let path = resolve_safe_path(root, path).ok()?;
    if !path.is_file() {
        return None;
    }
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(raw.trim_start_matches('\u{feff}')).ok()
}

fn merge_servers(servers: &mut Object, value: &Value) {
    if let Some(map) = value.get("mcpServers").unwrap_or(value).as_object() {
        for (key, raw) in map {
            if let Some(config) = declared_server(raw) {
                servers.insert(key.clone(), config);
            }
        }
    }
}

fn declared_servers(root: &Path, manifest: &Value) -> Object {
    let mut servers = Object::new();
    if let Some(root_mcp) = read_json(root, Path::new(".mcp.json")) {
        merge_servers(&mut servers, &root_mcp);
    }
    if let Some(declared) = manifest.get("mcpServers") {
        let sources = declared
            .as_array()
            .map_or_else(|| std::slice::from_ref(declared), Vec::as_slice);
        for source in sources {
            if let Some(path) = source.as_str() {
                if path.ends_with(".json") {
                    if let Some(config) = read_json(root, Path::new(path)) {
                        merge_servers(&mut servers, &config);
                    }
                }
            } else {
                merge_servers(&mut servers, source);
            }
        }
    }
    servers
}

fn enabled(settings: &Object, id: &str) -> Option<bool> {
    settings.get("enabledPlugins")?.get(id)?.as_bool()
}

pub(super) fn complete_rows(
    plugins: &Path,
    home: &Path,
    cwd: &Path,
    rows: &mut [Value],
    cache: &mut super::ListingSettings,
) {
    if rows.is_empty() {
        return;
    }
    // The 2.1.358 projectEnabled marker reports the on-disk project setting
    // even when that layer is excluded from the effective configuration.
    let (include_user, include_project, include_local) = cache.sources;
    let paths = [
        Some(scope_path(WritableScope::Project, home, cwd)),
        include_local.then(|| scope_path(WritableScope::Local, home, cwd)),
        include_user.then(|| scope_path(WritableScope::User, home, cwd)),
    ];
    for path in paths.iter().flatten() {
        super::listing_settings(cache, path.clone());
    }
    let empty = Object::new();
    let [project, local, user] = paths
        .each_ref()
        .map(|path| path.as_ref().map_or(&empty, |path| &cache.by_path[path]));
    rows.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
    for row in rows {
        let Some(id) = row["id"].as_str().map(str::to_owned) else {
            continue;
        };
        let name = id.split('@').next().unwrap_or(&id);
        let project_flag = enabled(project, &id);
        let user_flag = enabled(user, &id);
        let local_flag = enabled(local, &id);
        let effective = local_flag
            .or(project_flag.filter(|_| include_project))
            .or(user_flag);
        // Keep the durable scope's state for records from a different project.
        let current = row
            .get("projectPath")
            .and_then(Value::as_str)
            .is_none_or(|path| Path::new(path) == cwd);
        if current {
            if let Some(value) = effective {
                row["enabled"] = value.into();
            }
        }

        let mut has_user_config = false;
        if effective.is_some() && current {
            if let Some(root) = row
                .get("installPath")
                .and_then(Value::as_str)
                .and_then(|path| confined_cache_record_path(plugins, Path::new(path)))
            {
                let manifest = branding::plugin_manifest_path(&root)
                    .ok()
                    .and_then(|file| read_json(&root, file.strip_prefix(&root).ok()?))
                    .unwrap_or_default();
                has_user_config = manifest
                    .get("userConfig")
                    .and_then(Value::as_object)
                    .is_some_and(|m| !m.is_empty());
                if !plugin::discovery::resolve_skip_mcp_discovery(name, false, Some(&id)) {
                    let servers = declared_servers(&root, &manifest);
                    if !servers.is_empty() {
                        row["mcpServers"] = Value::Object(servers);
                    }
                }
            }
        }
        if row
            .get("mcpServers")
            .and_then(Value::as_object)
            .is_some_and(|m| !m.is_empty())
        {
            row["mcpServerNamespace"] = name.into();
        }
        if current && user_flag == Some(false) && effective == Some(true) {
            let source = if local_flag == Some(true) {
                "project, gitignored"
            } else {
                "project"
            };
            row["notes"] = json!([format!(
                "Disabled in ~/{}/settings.json but still loads — {source} settings enable it, which overrides your user setting",
                branding::DOT_DIR
            )]);
            row["noteDetails"] = json!([{"type":"ineffective-disable"}]);
        }
        row["projectEnabled"] = (project_flag == Some(true)).into();
        if has_user_config {
            row["hasUserConfig"] = true.into();
        }
    }
}

fn measured_bytes(root: &Path) -> Option<usize> {
    let mut bytes = 0usize;
    let mut pending = vec![root.to_path_buf()];
    while let Some(dir) = pending.pop() {
        for entry in std::fs::read_dir(dir).ok()? {
            let entry = entry.ok()?;
            let file_type = entry.file_type().ok()?;
            if file_type.is_dir() {
                pending.push(entry.path());
            } else if file_type.is_file() {
                bytes = bytes.checked_add(usize::try_from(entry.metadata().ok()?.len()).ok()?)?;
            }
        }
    }
    (bytes > 0).then_some(bytes)
}

pub(super) fn add_data_sizes(
    plugins: &Path,
    rows: &mut [Value],
    selector: Option<&str>,
) -> Result<(), &'static str> {
    let mut sizes = HashMap::new();
    for row in rows {
        let Some(id) = row["id"].as_str() else {
            continue;
        };
        if selector.is_some_and(|wanted| wanted != id) {
            continue;
        }
        // The data directory belongs to an id shared across installation scopes.
        let size = sizes.entry(id.to_owned()).or_insert_with(|| {
            let path = confined_plugin_data_path(plugins, id)?;
            let bytes = measured_bytes(&path)?;
            Some(json!({"bytes":bytes,"human":orchestrator::tool_result_persistence::format_bytes(bytes)}))
        });
        if let Some(size) = size {
            let row = row.as_object_mut().expect("installed row with id");
            let user_config = row.shift_remove("hasUserConfig");
            row.insert("dataDirSize".into(), size.clone());
            if let Some(value) = user_config {
                row.insert("hasUserConfig".into(), value);
            }
        }
    }
    if selector.is_some() && sizes.is_empty() {
        return Err("✘ --data-size names a plugin that is not installed");
    }
    Ok(())
}

pub(super) fn text(rows: &[Value]) -> String {
    let mut out = String::from("Installed plugins:\n\n");
    for row in rows {
        let id = row["id"].as_str().unwrap_or_default();
        let version = row["version"].as_str().unwrap_or("unknown");
        let scope = row["scope"].as_str().unwrap_or("user");
        let status = if row["enabled"] == true {
            "✔ enabled"
        } else {
            "✘ disabled"
        };
        let _ = writeln!(
            out,
            "  ❯ {id}\n    Version: {version}\n    Scope: {scope}\n    Status: {status}\n"
        );
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;
    use std::fs;

    #[derive(Parser)]
    struct Args {
        #[command(flatten)]
        list: super::super::ListArgs,
    }

    #[test]
    fn data_size_has_distinct_absent_all_and_full_id_forms() {
        assert_eq!(Args::parse_from(["list", "--json"]).list.data_size, None);
        assert_eq!(
            Args::parse_from(["list", "--data-size", "--json"])
                .list
                .data_size,
            Some(None)
        );
        assert_eq!(
            Args::parse_from(["list", "--json", "--data-size", "alpha@other"])
                .list
                .data_size,
            Some(Some("alpha@other".into()))
        );
    }

    #[test]
    fn data_size_measures_only_selected_id_across_scopes_and_omits_empty_dirs() {
        let temp = tempfile::tempdir().unwrap();
        let plugins = temp.path();
        fs::create_dir_all(plugins.join("data/alpha-other/nested")).unwrap();
        fs::create_dir_all(plugins.join("data/empty-other")).unwrap();
        fs::create_dir_all(plugins.join("data/beta-other")).unwrap();
        fs::write(plugins.join("data/alpha-other/nested/a"), [0; 1024]).unwrap();
        fs::write(plugins.join("data/alpha-other/b"), [1; 256]).unwrap();
        fs::write(plugins.join("data/beta-other/c"), b"x").unwrap();
        let mut rows = [
            json!({"id":"alpha@other","projectEnabled":false,"hasUserConfig":true}),
            json!({"id":"alpha@other","scope":"project"}),
            json!({"id":"empty@other"}),
            json!({"id":"beta@other"}),
        ];
        assert_eq!(
            add_data_sizes(plugins, &mut rows, Some("alpha")),
            Err("✘ --data-size names a plugin that is not installed")
        );
        add_data_sizes(plugins, &mut rows, Some("alpha@other")).unwrap();
        assert_eq!(
            serde_json::to_string(&rows[0]).unwrap(),
            r#"{"id":"alpha@other","projectEnabled":false,"dataDirSize":{"bytes":1280,"human":"1.3KB"},"hasUserConfig":true}"#
        );
        assert_eq!(rows[1]["dataDirSize"], rows[0]["dataDirSize"]);
        assert!(rows[3].get("dataDirSize").is_none());
        add_data_sizes(plugins, &mut rows, None).unwrap();
        assert!(rows[2].get("dataDirSize").is_none());
        assert_eq!(rows[3]["dataDirSize"], json!({"bytes":1,"human":"1 bytes"}));
    }

    #[cfg(unix)]
    #[test]
    fn never_measure_forged_paths_or_symlink_targets() {
        use std::os::unix::fs::symlink;
        let temp = tempfile::tempdir().unwrap();
        let plugins = temp.path().join("plugins");
        let root = plugins.join("data/alpha-other");
        let outside = temp.path().join("outside");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("secret"), b"private").unwrap();
        fs::write(root.join("ok"), b"OK").unwrap();
        symlink(&outside, root.join("subdir")).unwrap();
        symlink(outside.join("secret"), root.join("file")).unwrap();
        symlink(&outside, plugins.join("data/beta-other")).unwrap();
        let mut rows = [
            json!({"id":"alpha@other"}),
            json!({"id":"beta@other"}),
            json!({"id":"../../outside"}),
        ];
        add_data_sizes(&plugins, &mut rows, None).unwrap();
        assert_eq!(rows[0]["dataDirSize"]["bytes"], 2);
        assert!(rows[1].get("dataDirSize").is_none());
        assert!(rows[2].get("dataDirSize").is_none());
    }

    #[test]
    fn list_preserves_mcp_source_tokens_order_and_schema_defaults() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        fs::write(root.join(".mcp.json"),r#"{"mcpServers":{"z":{"command":"${CLAUDE_PLUGIN_ROOT}/tool","unused":1},"invalid":{"url":7}}}"#).unwrap();
        fs::write(root.join("extra.json"),r#"{"a":{"oauth":{"clientSecret":"discard","clientId":"cli"},"url":"https://example.test","type":"http"}}"#).unwrap();
        let manifest = json!({"mcpServers":["./extra.json", {"m":{"env":{"LIVE":"${HOME}"},"command":"echo"}}]});
        assert_eq!(
            serde_json::to_string(&declared_servers(root, &manifest)).unwrap(),
            r#"{"z":{"command":"${CLAUDE_PLUGIN_ROOT}/tool","args":[]},"a":{"type":"http","url":"https://example.test","oauth":{"clientId":"cli"}},"m":{"command":"echo","args":[],"env":{"LIVE":"${HOME}"}}}"#
        );
    }

    #[test]
    fn list_projects_scopes_namespaces_and_user_config_without_reading_values() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let plugins = home.join("plugins");
        let root = plugins.join("cache/other/alpha/1.0");
        let cwd = home.join("project");
        fs::create_dir_all(root.join(branding::CLAUDE_PLUGIN_MANIFEST_DIR)).unwrap();
        fs::write(root.join(branding::CLAUDE_PLUGIN_MANIFEST_DIR).join("plugin.json"),r#"{"name":"alpha","mcpServers":{"sample":{"command":"echo"}},"userConfig":{"option":{"sensitive":true}}}"#).unwrap();
        fs::create_dir_all(cwd.join(branding::DOT_DIR)).unwrap();
        fs::write(
            scope_path(WritableScope::Project, home, &cwd),
            r#"{"enabledPlugins":{"alpha@other":true}}"#,
        )
        .unwrap();
        fs::write(
            scope_path(WritableScope::Local, home, &cwd),
            r#"{"enabledPlugins":{"alpha@other":false}}"#,
        )
        .unwrap();
        let mut rows = [
            json!({"id":"other@z","enabled":true,"installPath":home}),
            json!({"id":"alpha@other","enabled":true,"installPath":root}),
        ];
        complete_rows(
            &plugins,
            home,
            &cwd,
            &mut rows,
            &mut super::super::ListingSettings::new(None),
        );
        assert_eq!(rows[0]["id"], "alpha@other");
        assert_eq!(rows[0]["enabled"], false);
        assert_eq!(rows[0]["projectEnabled"], true);
        assert_eq!(rows[0]["hasUserConfig"], true);
        assert_eq!(rows[0]["mcpServerNamespace"], "alpha");
        assert_eq!(
            rows[0]["mcpServers"],
            json!({"sample":{"command":"echo","args":[]}})
        );
        assert!(rows[1].get("mcpServers").is_none());
        assert_eq!(text(&rows[..1]), "Installed plugins:\n\n  ❯ alpha@other\n    Version: unknown\n    Scope: user\n    Status: ✘ disabled\n\n");
    }
}

#[cfg(test)]
mod redaction_tests {
    use super::*;

    #[test]
    fn declarations_keep_unexpanded_templates_but_hide_inline_credentials() {
        let http=declared_server(&json!({
            "type":"http","url":"https://user:fixture-secret@example.test/mcp?key=fixture-secret",
            "headers":{"Authorization":"Bearer fixture-secret","X-Api-Key":"${user_config.token}","Cookie":"${SESSION:-fixture-secret}"},
            "headersHelper":"echo --token=fixture-secret"
        })).unwrap();
        let stdio = declared_server(&json!({"command":"echo",
            "args":["--token","fixture-secret","--api-key=${user_config.key}",
                "${VAR:-fixture-secret}", "runner --token fixture-secret --port=123"],
            "env":{"SECRET_KEY":"fixture-secret","TOKEN":"${TOKEN}","LANG":"en","FOO":"${VAR:-fixture-secret}"}
        }))
        .unwrap();
        assert!(!http.to_string().contains("fixture-secret"));
        assert!(!stdio.to_string().contains("fixture-secret"));
        assert_eq!(http["url"], "https://example.test/mcp");
        assert_eq!(http["headers"]["X-Api-Key"], "${user_config.token}");
        assert_eq!(stdio["env"]["TOKEN"], "${TOKEN}");
        assert_eq!(stdio["env"]["LANG"], "en");
        assert_eq!(stdio["args"][2], "--api-key=${user_config.key}");
    }
}
