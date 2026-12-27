use super::*;
use std::collections::BTreeSet;

#[derive(Default)]
pub(in super::super) struct Inventory {
    pub(super) files: BTreeMap<String, &'static str>,
    pub(super) unchecked: Vec<(&'static str, String)>,
    pub(super) malformed: Vec<(&'static str, String)>,
    pub(super) remote: bool,
    markdown: BTreeMap<&'static str, BTreeSet<String>>,
    mcp: Vec<(String, Value)>,
    lsp: Vec<(String, Value)>,
    hooks: Vec<Value>,
    options: BTreeSet<(Option<String>, String)>,
}

impl Inventory {
    pub(in super::super) fn markdown(&mut self, kind: ComponentKind, paths: &[PathBuf]) {
        let section = match kind {
            ComponentKind::Skill => "skills",
            ComponentKind::Agent => "agents",
            ComponentKind::Command => "commands",
            ComponentKind::OutputStyle => "outputStyles",
        };
        for path in paths {
            self.files.insert(path.display().to_string(), kind.label());
            let name = if kind == ComponentKind::Skill {
                path.parent().and_then(Path::file_name)
            } else {
                path.file_stem()
            };
            if let Some(name) = name.and_then(|n| n.to_str()) {
                self.markdown
                    .entry(section)
                    .or_default()
                    .insert(name.into());
            }
        }
    }

    pub(in super::super) fn output_style(&mut self, path: &Path, title: Option<String>) {
        self.files
            .insert(path.display().to_string(), "output style");
        if let Some(name) = title.or_else(|| path.file_stem()?.to_str().map(str::to_owned)) {
            self.markdown
                .entry("outputStyles")
                .or_default()
                .insert(name);
        }
    }

    /// Validate auto-discovered, path-based and inline entries in one pass.
    /// Keep authored values for display, never an expanded environment or
    /// HTTP header value from the runtime's transport configuration.
    pub(in super::super) async fn validate_configs(
        &mut self,
        root: &Path,
        map: &serde_json::Map<String, Value>,
        prefix: &str,
        errors: &mut Vec<String>,
        warnings: &mut Vec<String>,
    ) {
        if let Some(options) = map.get("userConfig").and_then(Value::as_object) {
            self.options
                .extend(options.keys().map(|key| (None, key.clone())));
        }
        if let Some(channels) = map.get("channels").and_then(Value::as_array) {
            for channel in channels {
                if let (Some(server), Some(options)) = (
                    channel["server"].as_str(),
                    channel["userConfig"].as_object(),
                ) {
                    self.options.extend(
                        options
                            .keys()
                            .map(|key| (Some(server.to_owned()), key.clone())),
                    );
                }
            }
        }
        for (kind, field, default) in [
            ("hooks", "hooks", "hooks/hooks.json"),
            ("mcp", "mcpServers", ".mcp.json"),
            ("lsp", "lspServers", ".lsp.json"),
        ] {
            let mut seen = BTreeSet::new();
            let mut sources = Vec::new();
            if root.join(default).symlink_metadata().is_ok() {
                sources.push((default.to_string(), Value::String(format!("./{default}"))));
            }
            if let Some(value) = map.get(field) {
                if let Some(values) = value.as_array() {
                    sources.extend(
                        values
                            .iter()
                            .enumerate()
                            .map(|(i, v)| (format!("{field}[{i}]"), v.clone())),
                    );
                } else {
                    sources.push((field.to_string(), value.clone()));
                }
            }
            for (mut key, mut value) in sources {
                let file = value.is_string();
                if let Some(raw) = value.as_str() {
                    if field == "mcpServers" {
                        if raw.starts_with("http://") || raw.starts_with("https://") {
                            push_issue(
                                warnings,
                                prefix,
                                &key,
                                "External MCP source is not fetched during validation",
                            );
                            continue;
                        }
                        if raw.ends_with(".mcpb") || raw.ends_with(".dxt") {
                            push_issue(
                                warnings,
                                prefix,
                                &key,
                                "MCP bundle is validated at install time",
                            );
                            continue;
                        }
                    }
                    let Some(path) = declared_component_file(root, &key, raw, prefix, errors)
                    else {
                        if kind == "mcp"
                            && errors
                                .last()
                                .is_some_and(|s| s.ends_with(": Path not found"))
                        {
                            errors.pop();
                            push_issue(errors, prefix, &key, &format!("Path not found: {raw}. The plugin loader skips a missing MCP servers file without reporting it, so none of its servers will load."));
                        }
                        continue;
                    };
                    if !seen.insert(path.clone()) {
                        continue;
                    }
                    if kind != "lsp" && seen.len() > 16 {
                        self.unchecked
                            .push((kind, raw.trim_start_matches("./").into()));
                        continue;
                    }
                    if !path.is_file() {
                        push_issue(errors, prefix, &key, "Expected a regular file");
                        continue;
                    }
                    key = path.display().to_string();
                    self.files.insert(key.clone(), kind);
                    let text = match tokio::fs::read_to_string(&path).await {
                        Ok(text) => text,
                        Err(error) => {
                            push_issue(
                                errors,
                                prefix,
                                &key,
                                &format!("file: Cannot read {kind}: {error}"),
                            );
                            continue;
                        }
                    };
                    value = match serde_json::from_str(&text) {
                        Ok(value) => value,
                        Err(error) => {
                            let mut message = syntax_error(&text, &error);
                            if kind == "mcp" {
                                message.push_str(&format!(". {} loads no servers from the file, and /plugin shows an error that names the file.", branding::PRODUCT_NAME));
                            }
                            push_issue(errors, prefix, &key, &format!("json: {message}"));
                            if kind != "lsp" {
                                self.malformed
                                    .push((kind, raw.trim_start_matches("./").into()));
                            }
                            continue;
                        }
                    };
                }
                if !value.is_object() {
                    push_issue(errors, prefix, &key, "Invalid input");
                    continue;
                }
                match kind {
                    "mcp" => self.mcp_config(&value, file, &key, prefix, errors, warnings),
                    "hooks" => {
                        if !file
                            && value.get("hooks").is_some()
                            && branding::plugin_manifest_path(root)
                                .ok()
                                .as_deref()
                                .and_then(metadata_dir)
                                == Some(branding::CLAUDE_PLUGIN_MANIFEST_DIR)
                        {
                            push_issue(
                                warnings,
                                prefix,
                                &key,
                                "hooks.hooks: unknown hook event; entry ignored at runtime",
                            );
                            continue;
                        }
                        let wrapped = if file
                            || value.get("modules").is_some()
                            || value.get("hooks").is_some()
                        {
                            value
                        } else {
                            json!({"hooks": value})
                        };
                        validate_hooks_object(&wrapped, root, &key, prefix, errors);
                        if let Some(events) = wrapped["hooks"].as_object() {
                            for (event, groups) in events {
                                for group in array(groups) {
                                    for hook in array(&group["hooks"]) {
                                        let mut row = json!({"event":event});
                                        if let Some(matcher) = group.get("matcher") {
                                            row["matcher"] = matcher.clone();
                                        }
                                        row["type"] = hook["type"].clone();
                                        if let Some(command) = hook.get("command") {
                                            row["command"] = display::command(
                                                command.as_str().unwrap_or_default(),
                                            )
                                            .into();
                                        }
                                        if let Some(url) = hook["url"].as_str() {
                                            self.remote = true;
                                            row["url"] = json!(remote_target(url).0);
                                        }
                                        self.hooks.push(row);
                                    }
                                }
                            }
                        }
                    }
                    _ => {
                        validate_lsp_object(&value, &key, prefix, errors);
                        if let Value::Object(entries) = value {
                            self.lsp.extend(entries);
                        }
                    }
                }
            }
        }
    }

    fn mcp_config(
        &mut self,
        value: &Value,
        file: bool,
        key: &str,
        prefix: &str,
        errors: &mut Vec<String>,
        warnings: &mut Vec<String>,
    ) {
        let wrapped = file && value.get("mcpServers").is_some();
        let entries = if wrapped { &value["mcpServers"] } else { value };
        let Some(entries) = entries.as_object() else {
            push_issue(errors, prefix, key, "Invalid input");
            return;
        };
        for (name, entry) in entries {
            let ty = entry["type"].as_str().unwrap_or("stdio");
            // The parser intentionally skips bad rows. A successful parse of
            // the outer JSON alone does not establish that a server survived.
            let field = if !file {
                format!("{key}.{name}")
            } else if wrapped {
                format!("{key}: mcpServers.{name}")
            } else {
                format!("{key}: {name}")
            };
            if !mcp::server_entry_shape_is_valid(entry) {
                if !file {
                    push_issue(errors, prefix, "mcpServers", "Invalid input");
                    return;
                }
                let property = match ty {
                    "stdio" => "command",
                    "sdk" => "name",
                    _ => "url",
                };
                if !entry[property].is_string() {
                    push_issue(errors, prefix, &format!("{field}.{property}"), &format!(
                        "Invalid input: expected string, received {}. The plugin loader drops this server at load.", json_kind(entry.get(property))));
                } else {
                    push_issue(
                        errors,
                        prefix,
                        &field,
                        "Invalid input. The plugin loader drops this server at load.",
                    );
                }
                continue;
            }
            if !matches!(ty, "stdio" | "http" | "sse" | "ws" | "streamable-http") {
                continue;
            }
            self.check_options(entry, name, &field, prefix, errors);
            if let Some(url) = entry["url"].as_str().filter(|_| ty != "stdio") {
                self.remote = true;
                if !url.contains("${") && reqwest::Url::parse(url).is_err() {
                    push_issue(errors, prefix, &format!("{field}.url"), "url is not a valid absolute URL (for example \"https://host/path\"). The plugin loader marks this server as invalid config and it never connects.");
                }
                if entry.get("network").is_some() {
                    push_issue(warnings, prefix, &format!("{field}.network"), "'network' is read on stdio servers only; a remote server's host is read from its url. It will be ignored at load time.");
                }
            }
            self.mcp.push((name.clone(), entry.clone()));
        }
    }

    fn check_options(
        &self,
        entry: &Value,
        server: &str,
        path: &str,
        prefix: &str,
        errors: &mut Vec<String>,
    ) {
        let mut check = |field: String, text: &str| {
            for suffix in text.split("${user_config.").skip(1) {
                let Some((key, _)) = suffix.split_once('}') else {
                    continue;
                };
                if !is_identifier(key)
                    || self.options.contains(&(None, key.to_owned()))
                    || self
                        .options
                        .contains(&(Some(server.to_owned()), key.to_owned()))
                {
                    continue;
                }
                push_issue(
                    errors,
                    prefix,
                    &field,
                    &format!(
                        r#"references ${{user_config.{key}}}, which plugin.json does not declare under "userConfig" (or in this server's "channels" entry), so on a fresh install it cannot resolve: the loader drops the server or passes the literal text through. Declare the option or fix the key."#
                    ),
                );
            }
        };
        for field in ["command", "url", "headersHelper"] {
            if let Some(text) = entry[field].as_str() {
                check(format!("{path}.{field}"), text);
            }
        }
        for (i, arg) in array(&entry["args"]).iter().enumerate() {
            if let Some(text) = arg.as_str() {
                check(format!("{path}.args[{i}]"), text);
            }
        }
        for field in ["env", "headers"] {
            if let Some(fields) = entry[field].as_object() {
                for (key, value) in fields {
                    if let Some(text) = value.as_str() {
                        check(format!("{path}.{field}.{key}"), text);
                    }
                }
            }
        }
    }

    pub(super) fn project(&mut self, manifest: &Value) -> (Value, Value, Value) {
        let mut provides = json!({"modules": [], "hooks": self.hooks, "mcpServers": [], "lspServers": [], "monitors": [],
            "skills": [], "commands": [], "agents": [], "outputStyles": [], "themes": [], "workflows": [], "bin": []});
        let mut runs = empty_runs();
        let mut named = BTreeMap::<String, Vec<Value>>::new();
        let mut unread = Vec::new();
        let mut declared = Vec::new();
        for hook in &self.hooks {
            if hook["type"] == "command" {
                unread.push(json!({"kind":"hooks","name":hook["event"],"reason":"process"}));
            } else if let Some(host) = hook["url"].as_str().and_then(|url| remote_target(url).1) {
                let mut source = json!({"type":"hook","event":hook["event"]});
                if let Some(matcher) = hook.get("matcher") {
                    source["matcher"] = matcher.clone();
                }
                named.entry(host).or_default().push(source);
            }
        }
        self.mcp.sort_by(|a, b| a.0.cmp(&b.0));
        self.lsp.sort_by(|a, b| a.0.cmp(&b.0));
        for (name, entry) in &self.mcp {
            let ty = entry["type"].as_str().unwrap_or("stdio");
            let row = if ty == "stdio" {
                unread.push(json!({"kind":"mcpServers","name":name,"reason":"process"}));
                if let Some(hosts) = entry["network"]["hosts"].as_array() {
                    declared.push(name);
                    for host in hosts.iter().filter_map(Value::as_str) {
                        named
                            .entry(host.into())
                            .or_default()
                            .push(json!({"type":"declared","server":name}));
                    }
                }
                collect_env(&mut runs["mcpServerEnv"], name, entry);
                json!({"name": name, "type":ty, "target":display::command(entry["command"].as_str().unwrap_or_default()),"args":display::args(&entry["args"])})
            } else {
                let (target, host) = remote_target(entry["url"].as_str().unwrap_or_default());
                if let Some(host) = host {
                    named
                        .entry(host)
                        .or_default()
                        .push(json!({"type":"mcp","name":name}));
                } else {
                    unread.push(json!({"kind":"mcpServers","name":name,"reason":"url"}));
                }
                if let Some(cmd) = entry["headersHelper"].as_str() {
                    runs["mcpHeadersHelpers"]
                        .as_array_mut()
                        .unwrap()
                        .push(json!({"name":name, "command":display::command(cmd)}));
                }
                json!({"name":name,"type":ty,"target":target})
            };
            provides["mcpServers"].as_array_mut().unwrap().push(row);
        }
        for (name, entry) in &self.lsp {
            provides["lspServers"].as_array_mut().unwrap().push(
                json!({"name":name, "command":display::command(entry["command"].as_str().unwrap_or_default()),"args":display::args(&entry["args"])}),
            );
            collect_env(&mut runs["lspServerEnv"], name, entry);
            unread.push(json!({"kind":"lspServers","name":name,"reason":"process"}));
        }
        let monitors = manifest["experimental"]
            .get("monitors")
            .unwrap_or(&manifest["monitors"]);
        for monitor in array(monitors) {
            if let (Some(name), Some(command)) =
                (monitor["name"].as_str(), monitor["command"].as_str())
            {
                provides["monitors"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!({"name":name, "command":display::command(command)}));
                unread.push(json!({"kind":"monitors","name":name,"reason":"process"}));
            }
        }
        for kind in ["skills", "commands", "agents", "outputStyles"] {
            if let Some(items) = self.markdown.get(kind) {
                for name in items {
                    let id = format!("{}:{name}", manifest["name"].as_str().unwrap_or_default());
                    provides[kind].as_array_mut().unwrap().push(json!(id));
                    if matches!(kind, "skills" | "commands") {
                        unread.push(json!({"kind":kind,"name":id,"reason":"process"}));
                    }
                }
            }
        }
        for host in array(&manifest["network"]["hosts"])
            .iter()
            .filter_map(Value::as_str)
        {
            named
                .entry(host.into())
                .or_default()
                .push(json!({"type":"declared"}));
        }
        unread.dedup();
        let hosts = json!({"named": named.into_iter().map(|(host, sources)| json!({"host": host, "sources":sources})).collect::<Vec<_>>(),
            "unread": unread, "declared":{"plugin":manifest["network"]["hosts"].is_array(),"servers":declared}});
        (provides, hosts, runs)
    }
}

fn remote_target(raw: &str) -> (String, Option<String>) {
    if crate::commands::mcp::contains_fallback(raw) {
        return (display::endpoint(raw), None);
    }
    let authority = raw
        .split_once("://")
        .map(|(_, tail)| tail.split(['/', '?', '#']).next().unwrap_or_default())
        .unwrap_or_default();
    if !authority.contains("${") {
        if let Ok(mut url) = reqwest::Url::parse(raw) {
            if matches!(url.scheme(), "https" | "http" | "wss" | "ws") {
                url.set_query(None);
                url.set_fragment(None);
                let _ = url.set_password(None);
                let _ = url.set_username("");
                let host = url.host_str().map(|host| match url.port() {
                    Some(port) => format!("{host}:{port}"),
                    None => host.to_string(),
                });
                let target = url.to_string().replace("$%7B", "${").replace("%7D", "}");
                return (target, host);
            }
        }
    }
    let raw = raw.split(['?', '#']).next().unwrap_or_default();
    let target = match raw.split_once("://") {
        Some((scheme, rest)) if rest.contains('@') => {
            format!("{scheme}://{}", rest.rsplit('@').next().unwrap_or_default())
        }
        _ => raw.into(),
    };
    (target, None)
}

fn collect_env(rows: &mut Value, name: &str, config: &Value) {
    if let Some(env) = config["env"].as_object().filter(|env| !env.is_empty()) {
        rows.as_array_mut()
            .unwrap()
            .push(json!({"name":name,"env":env.keys().collect::<Vec<_>>()}));
    }
}

pub(super) fn empty_runs() -> Value {
    json!({"mcpServerEnv": [], "mcpHeadersHelpers": [], "mcpBundlesNotListed": [], "lspServerEnv": [],
        "skillHooks": [], "inlineShell": [], "subagentStatusLine": [], "optionDefaults": []})
}
