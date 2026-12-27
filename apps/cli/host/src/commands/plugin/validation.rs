//! CLI validation is read-only. Build one report for both renderers so JSON,
//! text, strict mode and the directory profile share the same verdict.
use super::*;
use serde_json::{json, Value};
use std::collections::BTreeMap;

mod directory;
mod inventory;
mod render;
pub(super) use inventory::Inventory;

pub(super) async fn run(args: &ValidateArgs) -> i32 {
    let result = report(args).await;
    if args.json {
        println!("{result:#}");
    } else {
        print!("{}", render::text(&result));
    }
    if result["success"] == true {
        SUCCESS
    } else {
        RUNTIME_ERROR
    }
}

#[derive(Default)]
struct Validation {
    target: PathBuf,
    kind: Option<ManifestKind>,
    value: Value,
    errors: Vec<String>,
    warnings: Vec<String>,
    inventory: Inventory,
}

pub(super) async fn report(args: &ValidateArgs) -> Value {
    let path = std::path::absolute(&args.path).unwrap_or_else(|_| args.path.clone().into());
    let mut check = Validation {
        target: path.clone(),
        ..Default::default()
    };
    if let Some((manifest, kind)) = resolve_manifest(&path).await {
        check.target = manifest;
        check.kind = Some(kind);
        check.inspect(kind).await;
    } else if path.is_dir()
        && ["skills", "agents", "commands"]
            .iter()
            .any(|name| path.join(name).is_dir())
    {
        validate_component_directory(&path, "", &mut check.errors, &mut check.warnings).await;
    } else {
        check.kind = Some(ManifestKind::Plugin);
        if path.is_dir() {
            let dir = branding::PLUGIN_MANIFEST_DIR;
            check.errors.push(format!("directory: No manifest found in directory. Expected {dir}/marketplace.json or {dir}/plugin.json"));
        } else {
            check
                .errors
                .push(format!("file: File not found: {}", path.display()));
        }
    }
    check.finish(args)
}

impl Validation {
    async fn inspect(&mut self, kind: ManifestKind) {
        let root = manifest_root(&self.target);
        let relative = self.target.strip_prefix(&root).unwrap_or(&self.target);
        let safe = match resolve_safe_path(&root, relative) {
            Ok(path) if path.is_file() => path,
            Ok(_) => {
                self.errors
                    .push("file: Manifest must be a regular file".into());
                return;
            }
            Err(error) => {
                push_safe_path_error(&mut self.errors, "", "file", error);
                return;
            }
        };
        let raw = match tokio::fs::read_to_string(safe).await {
            Ok(raw) => raw,
            Err(error) => {
                self.errors.push(format!(
                    "file: Cannot read {}: {error}",
                    self.target.display()
                ));
                return;
            }
        };
        self.value = match serde_json::from_str(&raw) {
            Ok(value) => value,
            Err(error) => {
                self.errors
                    .push(format!("json: {}", syntax_error(&raw, &error)));
                return;
            }
        };
        let value = &self.value;
        let errors = &mut self.errors;
        let warnings = &mut self.warnings;
        match kind {
            ManifestKind::Plugin => {
                validate_plugin_manifest_fields(value, errors, warnings);
                let invalid_schema = !errors.is_empty();
                self.inventory =
                    validate_component_directory_with_manifest(&root, value, "", errors, warnings)
                        .await;
                // Schema rejection prevents the reference's metadata advice.
                let schema_failed = invalid_schema
                    || errors
                        .iter()
                        .any(|issue| issue == "mcpServers: Invalid input");
                let (mut hints, mut issues): (Vec<_>, Vec<_>) = warnings.drain(..).partition(|w| {
                    w.starts_with("version: No version")
                        || w.starts_with("description: No description")
                        || w.starts_with("author: No author")
                });
                if !schema_failed {
                    if let Some(name) = value["name"].as_str().filter(|n| {
                        !n.bytes()
                            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                    }) {
                        issues.push(format!("name: Plugin name \"{name}\" is not kebab-case. {} accepts it, but the Claude.ai marketplace sync requires kebab-case (lowercase letters, digits, and hyphens only, e.g., \"my-plugin\").", branding::PRODUCT_NAME));
                    }
                    issues.append(&mut hints);
                }
                *warnings = issues;
            }
            ManifestKind::Marketplace => {
                validate_marketplace_manifest(&root, value, errors, warnings).await;
                if errors.is_empty() {
                    if value["plugins"].as_array().is_some_and(Vec::is_empty) {
                        warnings.push("plugins: Marketplace has no plugins defined".into());
                    }
                    if value["metadata"]["description"]
                        .as_str()
                        .is_none_or(str::is_empty)
                    {
                        warnings.push("description: No marketplace description provided. Adding a description helps users understand what this marketplace offers".into());
                    }
                }
            }
        }
    }

    fn finish(mut self, args: &ValidateArgs) -> Value {
        let valid = self.errors.is_empty();
        let mut success = valid && (!args.strict || self.warnings.is_empty());
        let mut manifest = self
            .kind
            .map(|kind| file_report(&self.target, kind.label()));
        let mut contents = BTreeMap::new();
        for (level, items) in [("errors", &self.errors), ("warnings", &self.warnings)] {
            for issue in items {
                let (field, message) = split_issue(issue);
                let component = self.inventory.files.get(field).copied().or_else(|| {
                    if self.kind.is_none() && Path::new(field).is_absolute() {
                        Some(if field.ends_with("SKILL.md") {
                            "skill"
                        } else if field.contains("/agents/") {
                            "agent"
                        } else {
                            "command"
                        })
                    } else {
                        None
                    }
                });
                let (row, path, detail) = if let Some(kind) = component {
                    let row = contents
                        .entry(field)
                        .or_insert_with(|| file_report(Path::new(field), kind));
                    let (path, detail) = message.split_once(": ").unwrap_or(("file", message));
                    (row, path, detail)
                } else {
                    let row = match &mut manifest {
                        Some(row) => row,
                        None => contents
                            .entry(field)
                            .or_insert_with(|| file_report(&self.target, "components")),
                    };
                    (row, field, message)
                };
                row[level]
                    .as_array_mut()
                    .unwrap()
                    .push(json!({"path": path, "message": detail, "code": null}));
            }
        }
        let mut contents: Vec<_> = contents.into_values().collect();
        for (kind, label) in [("mcp", "MCP server"), ("hooks", "hooks")] {
            let count = self
                .inventory
                .unchecked
                .iter()
                .filter(|(k, _)| *k == kind)
                .count();
            if count != 0 {
                let plural = if count == 1 { "" } else { "s" };
                let mut row = file_report(&self.target, kind);
                row["warnings"] = json!([{
                    "path":"directory",
                    "message":format!("plugin.json names more than 16 {label} files; {count} file{plural} past that limit were not examined. The plugin loader reads them all, so validate those files separately."),
                    "code":null,
                }]);
                contents.push(row);
                success &= !args.strict;
            }
        }
        let directory = directory::check(&self, args);
        success &= directory["failure"].is_null();
        let mut provides = Value::Null;
        let mut hosts = Value::Null;
        let mut runs = Value::Null;
        let mut advice = Vec::new();
        if valid && self.inventory.unchecked.is_empty() {
            match self.kind {
                Some(ManifestKind::Plugin) if metadata_dir(&self.target).is_some() => {
                    (provides, hosts, runs) = self.inventory.project(&self.value);
                    advice = directory::advice(&self.target, &self.value);
                }
                Some(ManifestKind::Marketplace) => {
                    runs = inventory::empty_runs();
                    runs["entries"] = json!([]);
                }
                _ => {}
            }
        }
        json!({
            "success": success, "strict": args.strict, "target": self.target.to_string_lossy(),
            "manifest": manifest, "contents": contents,
            "provides": provides, "hosts": hosts, "runs": runs, "advice": advice, "directory": directory
        })
    }
}

fn file_report(path: &Path, kind: &str) -> Value {
    json!({"file": path.to_string_lossy(), "type": kind, "errors": [], "warnings": [],
           "notes": [], "gatingHooks": [], "wasm": [], "modules": []})
}

fn split_issue(issue: &str) -> (&str, &str) {
    if issue.starts_with("Unknown field '")
        || issue.starts_with("Field '")
        || issue.starts_with('\'')
    {
        if let Some(field) = issue.split('\'').nth(1) {
            return (field, issue);
        }
    }
    issue.split_once(": ").unwrap_or(("manifest", issue))
}

fn syntax_error(raw: &str, error: &serde_json::Error) -> String {
    let detail = match raw.trim() {
        "{" => "Expected '}'".into(),
        "[" => "Expected ']'".into(),
        value if value.starts_with(|c: char| c.is_ascii_alphabetic()) => {
            let ident: String = value
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                .collect();
            format!("Unexpected identifier \"{ident}\"")
        }
        _ => return format!("Invalid JSON syntax: {error}"),
    };
    format!("Invalid JSON syntax: JSON Parse error: {detail}")
}

fn array(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

#[cfg(test)]
mod tests;
