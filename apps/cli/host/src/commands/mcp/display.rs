//! Display authored values rather than interpolated secrets. Connection probes
//! always receive the original, fully parsed runtime spec.
use super::{display_command, redacted, visible_stdio_args};
use super::{
    global_config_path, project_key, project_mcp_json_read_path, visible_endpoint, ConfigScope,
};
use lingxi_core::host::{McpHeaders, McpTransportSpec};
use lingxi_core::types::utf16_json::{JsonValueView, Utf16JsonProjection};
use lingxi_core::types::SettingsScope;
use mcp::McpServerConfig;
use serde_json::Value;
use std::collections::HashMap;

type Entries = HashMap<Vec<u16>, Value>;

/// Match the runtime's per-entry UTF-16 projection. A non-scalar name or
/// unrelated malformed sibling must never force a fallback to expanded data.
fn entries(map: Option<JsonValueView<'_>>) -> Entries {
    map.and_then(|v| v.object_entries())
        .unwrap_or_default()
        .into_iter()
        .filter_map(|entry| {
            let raw = entry.value.to_projection().ok()?.to_json_string().ok()?;
            Some((entry.code_units.to_vec(), serde_json::from_str(&raw).ok()?))
        })
        .collect()
}

/// Retain only the MCP declarations, never the entire global settings file.
#[derive(Default)]
pub(super) struct Authored {
    user: Entries,
    local: Entries,
    project: Entries,
    inline: HashMap<Vec<u16>, McpServerConfig>,
}

impl Authored {
    pub(super) fn load((user, project, local): super::Sources) -> Self {
        let global = (user || local)
            .then(global_config_path)
            .flatten()
            .and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|raw| Utf16JsonProjection::parse(&raw).ok());
        let project = project
            .then(project_mcp_json_read_path)
            .flatten()
            .and_then(|path| {
                mcp::config_diagnostics::read_mcp_config_file(
                    &path,
                    ConfigScope::Settings(SettingsScope::Project),
                )
                .ok()
            })
            .and_then(|raw| Utf16JsonProjection::parse(&raw).ok());
        Self {
            user: entries(
                global
                    .as_ref()
                    .filter(|_| user)
                    .and_then(|v| v.get_property("mcpServers")),
            ),
            local: entries(
                global
                    .as_ref()
                    .filter(|_| local)
                    .and_then(|v| v.get_property("projects"))
                    .and_then(|v| v.get_property(&project_key()?))
                    .and_then(|v| v.get_property("mcpServers")),
            ),
            project: entries(
                project
                    .as_ref()
                    .and_then(|v| v.get_property("mcpServers").or_else(|| v.at_pointer(""))),
            ),
            inline: Default::default(),
        }
    }

    /// The user may have spelled a plugin path via a symlink. That path is
    /// for presentation only. Never replace the config used for execution.
    pub(super) fn add_inline(&mut self, configs: Vec<McpServerConfig>) {
        for cfg in configs {
            self.inline.entry(cfg.authored_name_units()).or_insert(cfg);
        }
    }

    fn view<'a>(&'a self, cfg: &'a McpServerConfig) -> &'a McpServerConfig {
        if is_plugin(cfg) {
            self.inline.get(&cfg.authored_name_units()).unwrap_or(cfg)
        } else {
            cfg
        }
    }

    fn entry(&self, cfg: &McpServerConfig) -> Option<&Value> {
        let map = match cfg.scope {
            ConfigScope::Settings(SettingsScope::User) => &self.user,
            ConfigScope::Settings(SettingsScope::Local) => &self.local,
            ConfigScope::Settings(SettingsScope::Project) => &self.project,
            _ if cfg.metadata.expanded_from_env => return Some(&Value::Null),
            _ => return None,
        };
        // The source file can change between inspection and discovery. A
        // missing field is hidden, never replaced by its runtime value.
        Some(map.get(&cfg.authored_name_units()).unwrap_or(&Value::Null))
    }

    pub(super) fn summary(&self, cfg: &McpServerConfig) -> String {
        let cfg = self.view(cfg);
        let raw = self.entry(cfg);
        match &cfg.spec {
            McpTransportSpec::Stdio { .. } if cfg.metadata.redact_plugin_details => "stdio".into(),
            McpTransportSpec::Http { .. } if cfg.metadata.redact_plugin_details => {
                "http (HTTP)".into()
            }
            McpTransportSpec::Sse { .. } if cfg.metadata.redact_plugin_details => {
                "sse (SSE)".into()
            }
            McpTransportSpec::Stdio { command, args, .. } => {
                let command = display_command(field(raw, "command", command));
                let args = arg_text(raw, args);
                if args.is_empty() {
                    command
                } else {
                    format!("{command} {args}")
                }
            }
            McpTransportSpec::Sse { url, .. } => {
                format!("{} (SSE)", visible_endpoint(field(raw, "url", url)))
            }
            McpTransportSpec::Http { url, .. } => {
                format!("{} (HTTP)", visible_endpoint(field(raw, "url", url)))
            }
            McpTransportSpec::WebSocket { url, .. } => {
                let url = if is_plugin(cfg) {
                    "ws"
                } else {
                    field(raw, "url", url)
                };
                format!("{} (WS)", visible_endpoint(url))
            }
            other => other.kind().to_string(),
        }
    }

    pub(super) fn print_details(&self, cfg: &McpServerConfig) {
        let cfg = self.view(cfg);
        let raw = self.entry(cfg);
        let plugin = is_plugin(cfg);
        match &cfg.spec {
            McpTransportSpec::Stdio { command, args, env } => {
                println!("  Type: stdio");
                if plugin {
                    println!("  Command: stdio");
                } else {
                    println!(
                        "  Command: {}",
                        display_command(field(raw, "command", command))
                    );
                    let args = arg_text(raw, args);
                    if !args.is_empty() {
                        println!("  Args: {args}");
                    }
                }
                if !env.is_empty() {
                    println!("  Environment:");
                    if plugin {
                        for key in ["CLAUDE_PLUGIN_ROOT", "CLAUDE_PLUGIN_DATA"] {
                            if env.contains_key(key) {
                                println!("    {key}=[REDACTED]");
                            }
                        }
                        for key in &cfg.metadata.authored_env_keys {
                            if !matches!(key.as_str(), "CLAUDE_PLUGIN_ROOT" | "CLAUDE_PLUGIN_DATA")
                            {
                                println!("    {key}=[REDACTED]");
                            }
                        }
                    } else {
                        let authored = raw.map(|v| &v["env"]);
                        let mut keys = cfg.metadata.authored_env_keys.iter().collect::<Vec<_>>();
                        if keys.is_empty() {
                            keys.extend(env.keys());
                            keys.sort_unstable();
                        }
                        for key in keys {
                            if let Some(value) = env.get(key) {
                                println!(
                                    "    {key}={}",
                                    redacted(key, field(authored, key, value))
                                );
                            }
                        }
                    }
                }
            }
            McpTransportSpec::Sse {
                url,
                headers,
                oauth,
                ..
            }
            | McpTransportSpec::Http {
                url,
                headers,
                oauth,
                ..
            } => {
                println!("  Type: {}", cfg.spec.kind());
                print_remote(
                    raw,
                    url,
                    headers,
                    cfg.metadata
                        .redact_plugin_details
                        .then_some(cfg.spec.kind()),
                );
                if let Some(oauth) = oauth {
                    let mut flags = Vec::new();
                    if oauth.client_id.as_ref().is_some_and(|id| !id.is_empty()) {
                        flags.push("client_id configured".to_owned());
                    }
                    if let Some(port) = oauth.callback_port {
                        flags.push(format!("callback_port {port}"));
                    }
                    if !flags.is_empty() {
                        println!("  OAuth: {}", flags.join(", "));
                    }
                }
            }
            McpTransportSpec::WebSocket { url, headers, .. } => {
                println!("  Type: ws");
                print_remote(raw, url, headers, plugin.then_some("ws"));
            }
            other => println!("  Type: {}", other.kind()),
        }
    }
}

fn is_plugin(cfg: &McpServerConfig) -> bool {
    cfg.metadata.provenance_source.as_deref() == Some("plugin")
}

fn field<'a>(raw: Option<&'a Value>, key: &str, fallback: &'a str) -> &'a str {
    match raw {
        Some(value) => value
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or("[REDACTED]"),
        None => fallback,
    }
}

fn arg_text(raw: Option<&Value>, args: &[String]) -> String {
    match raw {
        Some(value) => visible_stdio_args(
            value["args"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str),
        ),
        None => visible_stdio_args(args.iter().map(String::as_str)),
    }
}

fn print_remote(raw: Option<&Value>, url: &str, headers: &McpHeaders, placeholder: Option<&str>) {
    let url = placeholder.unwrap_or_else(|| field(raw, "url", url));
    if url.is_empty() {
        println!("  URL:");
    } else {
        println!("  URL: {}", visible_endpoint(url));
    }
    if !headers.is_empty() {
        println!("  Headers:");
        let authored = raw.map(|v| &v["headers"]);
        for (key, value) in headers {
            let value = if placeholder.is_some() {
                "[REDACTED]".to_owned()
            } else {
                redacted(key, field(authored, key, value))
            };
            println!("    {key}: {value}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_source_fields_never_fall_back_to_runtime_secrets() {
        let entry = serde_json::json!({"command":"private","args":["private"]});
        let cfg = mcp::json_config::build_server_from_json_entry(
            "test",
            &entry,
            ConfigScope::Settings(SettingsScope::Project),
        )
        .unwrap();
        let mut authored = Authored::default();
        assert_eq!(authored.summary(&cfg), "[REDACTED]");
        authored.project.insert(
            cfg.authored_name_units(),
            serde_json::json!({"command":"echo"}),
        );
        assert_eq!(authored.summary(&cfg), "echo");
        assert_eq!(field(Some(&Value::Null), "X-Mode", "private"), "[REDACTED]");
    }

    #[test]
    fn inspection_masks_literal_credentials_in_remote_endpoints() {
        for (kind, scheme, label) in [
            ("http", "https", "HTTP"),
            ("sse", "https", "SSE"),
            ("ws", "wss", "WS"),
        ] {
            let url = format!("{scheme}://user:secret@host/path/?token=private#fragment");
            let entry = serde_json::json!({"type":kind, "url":url});
            let cfg = mcp::json_config::build_server_from_json_entry(
                "test",
                &entry,
                ConfigScope::Dynamic,
            )
            .unwrap();
            assert_eq!(
                Authored::default().summary(&cfg),
                format!("{scheme}://host/path/ ({label})")
            );
        }
    }
}
