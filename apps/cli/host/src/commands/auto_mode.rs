//! `lingxi-cli auto-mode` — Inspect or reset auto mode classifier configuration.
//!
//! Byte-parity with claude-code `claude auto-mode`. Four children:
//!
//! * `defaults` prints the 2.1.358 built-in rules, optionally filtered by label.
//! * `config` expands the user's configured rule slots over the same defaults.
//! * `critique` — local structural feedback on the effective auto-mode rules.
//!   Claude's command labels this as AI feedback; LingXi keeps the command
//!   offline in the CLI layer and reports deterministic issues instead.
//! * `reset` — strip the `autoMode` section from the user `settings.json`
//!   (2.1.212 `autoModeResetHandler`/`FbT`). Byte-faithful confirmation and
//!   status messages; `-y`/`--yes` skips the prompt. lingxi's settings writer
//!   preserves every unknown key verbatim (`migrations::settings_update`), so
//!   CC's lossy-write guard — which warns that the schema-validated rewrite
//!   would drop entries "this version of Claude Code cannot parse" — has no
//!   lingxi analog and is intentionally omitted, as is the managed/`--settings`
//!   residual-source note (lingxi does not merge `autoMode` from those sources).

use std::path::Path;

use clap::{Args, Subcommand};
use migrations::settings_update::update_settings;
use serde_json::Value;

use crate::exit_codes::{RUNTIME_ERROR, SUCCESS};

// Verbatim `claude auto-mode defaults` from the release used by the
// runtime classifier. Preserve the external rule vocabulary on this CLI.
const DEFAULT_RULES_JSON: &str = include_str!("auto_mode_defaults_358.json");

/// `auto-mode` payload. Bare `lingxi-cli auto-mode` (no child) prints help —
/// modelled by an `Option<Sub>` so clap never hard-errors on the parent.
#[derive(Debug, Clone, Args)]
pub struct Cli {
    /// Inspection subcommand (`config`, `defaults`, `critique`). Absent prints
    /// the parent help text, matching claude's bare-parent behaviour.
    #[command(subcommand)]
    pub command: Option<Sub>,
}

/// `auto-mode` children — names + one-line descriptions byte-match
/// `claude auto-mode --help`.
#[derive(Debug, Clone, Subcommand)]
pub enum Sub {
    /// Print the effective auto mode config as JSON: your settings where set,
    /// defaults otherwise
    Config,
    /// Get AI feedback on your custom auto mode rules
    Critique(CritiqueArgs),
    /// Print the default auto mode environment, allow, soft_deny, and hard_deny
    /// rules as JSON
    Defaults(DefaultsArgs),
    /// Reset auto mode configuration to the shipped defaults by removing the
    /// autoMode section from your user settings file
    Reset(ResetArgs),
}

/// Options for `auto-mode defaults`.
#[derive(Debug, Clone, Args, Default)]
pub struct DefaultsArgs {
    /// Show only rules whose label starts with this prefix (case-insensitive)
    #[arg(long, value_name = "prefix")]
    pub label: Option<String>,
}

/// Options for `auto-mode reset`.
#[derive(Debug, Clone, Args)]
pub struct ResetArgs {
    /// Skip the confirmation prompt
    #[arg(short = 'y', long)]
    pub yes: bool,
}

/// Options for `auto-mode critique`.
#[derive(Debug, Clone, Args)]
pub struct CritiqueArgs {
    /// Override which model is used
    #[arg(long, value_name = "model")]
    pub model: Option<String>,
}

/// Run the `auto-mode` family. Never starts an LLM turn or hits the network.
pub async fn run(cli: &Cli) -> i32 {
    match &cli.command {
        None => {
            // Bare `auto-mode`: clap prints help for a subcommand-less parent
            // before this runs; this is a defensive fallback that succeeds
            // without touching the model.
            print_help_hint();
            SUCCESS
        }
        Some(Sub::Defaults(args)) => print_rules(args.label.as_deref(), None),
        Some(Sub::Config) => print_rules(None, user_auto_mode_rules().as_ref()),
        Some(Sub::Critique(args)) => critique_rules(args),
        Some(Sub::Reset(args)) => {
            let path = crate::run::lingxi_home_dir().join("settings.json");
            reset_auto_mode(&path, args.yes, || {
                confirm("Reset auto mode configuration to defaults?")
            })
        }
    }
}

/// `auto-mode reset` — remove the `autoMode` section from the user
/// `settings.json`, restoring the shipped-default classifier rules.
///
/// Mirrors 2.1.212 `FbT`: a missing / empty / autoMode-free settings file is
/// reported as already-default (exit 0); a file with an `autoMode` section is
/// listed, confirmed (unless `yes`), and rewritten with the section removed —
/// every other key preserved by the JSON-faithful settings writer. Broken JSON
/// and write failures are surfaced with the byte-faithful error lines and exit
/// non-zero, matching `im(...)`.
///
/// `confirm` is only invoked when `!yes`; it is injected so tests can drive the
/// accept / decline branches without a tty.
fn reset_auto_mode(path: &Path, yes: bool, confirm: impl FnOnce() -> bool) -> i32 {
    let content = match std::fs::read_to_string(path) {
        Ok(c) => c,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => {
            eprintln!("Could not read {}: {e}", path.display());
            return RUNTIME_ERROR;
        }
    };

    // Empty / whitespace-only file behaves like "no settings" (autoMode absent).
    let parsed: Option<Value> = if content.trim().is_empty() {
        None
    } else {
        match serde_json::from_str::<Value>(&content) {
            Ok(v) if v.is_object() => Some(v),
            // Broken JSON, or a top-level non-object, is unusable — matches CC's
            // `n && !yYa(o)` invalid-settings branch (`cbs`).
            _ => {
                eprintln!(
                    "The settings file at {} contains invalid JSON — fix or remove it, \
                     then re-run reset.",
                    path.display()
                );
                return RUNTIME_ERROR;
            }
        }
    };

    let section = parsed.as_ref().and_then(|v| v.get("autoMode"));
    let Some(section) = section else {
        println!(
            "Auto mode configuration is already at defaults — {} has no autoMode section.",
            path.display()
        );
        return SUCCESS;
    };

    println!(
        "This resets auto mode to the shipped defaults by removing the autoMode section from {}:",
        path.display()
    );
    for entry in describe_auto_mode_entries(section) {
        println!("  - {entry}");
    }

    if !yes && !confirm() {
        eprintln!("Aborted.");
        return RUNTIME_ERROR;
    }

    match update_settings(path, vec![("autoMode".to_string(), None)]) {
        Ok(()) => {
            println!(
                "Auto mode configuration reset to defaults — autoMode section removed from {}.",
                path.display()
            );
            println!("Run `lingxi-cli auto-mode config` to see the effective rules.");
            SUCCESS
        }
        Err(_) => {
            eprintln!(
                "Could not write {} — check file permissions and disk space \
                 (run with --debug for the underlying error).",
                path.display()
            );
            RUNTIME_ERROR
        }
    }
}

/// One human-readable line per `autoMode` sub-key (2.1.212 `kKf`): an
/// array-valued rule bucket is `"<key> (<n> entry|entries)"`, any other value
/// is the bare key. A non-object `autoMode` value collapses to the single
/// `"autoMode (unrecognized value)"` line.
fn describe_auto_mode_entries(section: &Value) -> Vec<String> {
    match section.as_object() {
        Some(map) => map
            .iter()
            .map(|(key, value)| match value.as_array() {
                Some(arr) => format!(
                    "{key} ({} {})",
                    arr.len(),
                    plural(arr.len(), "entry", "entries")
                ),
                None => key.clone(),
            })
            .collect(),
        None => vec!["autoMode (unrecognized value)".to_string()],
    }
}

/// `n === 1 ? singular : plural` (2.1.212 `It`).
fn plural(n: usize, singular: &'static str, plural: &'static str) -> &'static str {
    if n == 1 {
        singular
    } else {
        plural
    }
}

/// Read a `y`/`n` confirmation from stdin. Returns false when stdin is not a
/// tty or on any read failure (fail-closed → the reset is treated as declined,
/// matching CC's `--yes`-required behaviour under a non-interactive stream).
fn confirm(prompt: &str) -> bool {
    use std::io::{IsTerminal as _, Write as _};
    if !std::io::stdin().is_terminal() {
        eprintln!("{prompt} [refusing without a tty; pass --yes to confirm]");
        return false;
    }
    print!("{prompt} [y/N] ");
    if std::io::stdout().flush().is_err() {
        return false;
    }
    let mut line = String::new();
    if std::io::stdin().read_line(&mut line).is_err() {
        return false;
    }
    let answer = line.trim().to_ascii_lowercase();
    answer == "y" || answer == "yes"
}

fn print_rules(label_prefix: Option<&str>, overrides: Option<&Value>) -> i32 {
    let Some(mut value) = default_rules_value() else {
        return RUNTIME_ERROR;
    };
    if let Some(overrides) = overrides {
        apply_configured_rules(&mut value, overrides);
    }
    if let Some(prefix) = label_prefix {
        filter_rules_by_label(&mut value, &prefix.to_lowercase());
    }
    match serde_json::to_string_pretty(&value) {
        Ok(s) => {
            println!("{s}");
            SUCCESS
        }
        Err(e) => {
            eprintln!("lingxi-cli auto-mode: failed to serialise config: {e}");
            RUNTIME_ERROR
        }
    }
}

// A nonempty override replaces its slot. Only the first $defaults
// marker inserts the built-in rules, at the position the user chose.
fn apply_configured_rules(value: &mut Value, overrides: &Value) {
    for (key, defaults) in value.as_object_mut().expect("defaults object") {
        let Some(entries) = overrides.get(key).and_then(Value::as_array) else {
            continue;
        };
        if entries.is_empty() || !entries.iter().all(Value::is_string) {
            continue;
        }
        let mut original = defaults
            .as_array_mut()
            .map(std::mem::take)
            .unwrap_or_default();
        let mut expanded = Vec::new();
        for entry in entries {
            if entry == "$defaults" {
                expanded.append(&mut original);
            } else {
                expanded.push(entry.clone());
            }
        }
        *defaults = Value::Array(expanded);
    }
}

fn filter_rules_by_label(value: &mut Value, prefix: &str) {
    for rules in value.as_object_mut().expect("defaults object").values_mut() {
        if let Some(items) = rules.as_array_mut() {
            items.retain(|item| {
                item.as_str()
                    .or_else(|| item.get("label")?.as_str())
                    .is_some_and(|text| {
                        let text = text.to_lowercase();
                        text.starts_with(prefix) || text.replace("**", "").starts_with(prefix)
                    })
            });
        }
    }
}

fn default_rules_value() -> Option<serde_json::Value> {
    let value: serde_json::Value = match serde_json::from_str(DEFAULT_RULES_JSON) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("lingxi-cli auto-mode: failed to parse embedded defaults: {e}");
            return None;
        }
    };
    Some(value)
}

/// Does this `autoMode` settings value carry any custom rules?
///
/// True iff at least one of the four sections is a NON-EMPTY array — the
/// oracle's `gyi(...)` test. A present-but-empty `allow: []` is not a custom
/// rule set, and treating it as one would critique nothing and report success.
pub(crate) fn has_custom_rules(auto_mode: &Value) -> bool {
    ["allow", "soft_deny", "hard_deny", "environment"]
        .iter()
        .any(|k| {
            auto_mode
                .get(*k)
                .and_then(Value::as_array)
                .is_some_and(|a| !a.is_empty())
        })
}

/// Read the user's `autoMode` settings section, if any.
fn user_auto_mode_rules() -> Option<Value> {
    let path = crate::run::lingxi_home_dir().join("settings.json");
    let raw = std::fs::read_to_string(path).ok()?;
    let doc: Value = serde_json::from_str(&raw).ok()?;
    doc.get("autoMode").cloned()
}

/// `auto-mode critique` — review the user's CUSTOM rules.
///
/// This used to critique the shipped DEFAULTS, which meant it never looked at
/// the user's rules at all and reported the same thing on every machine. The
/// oracle critiques `autoMode` from settings and, when there are none, says so
/// rather than grading a document the user did not write.
///
/// Divergence, deliberate: where the oracle sends the rules to a model for a
/// prose critique, this runs the local structural critique — consistent with
/// this port shipping a deterministic offline classifier instead of the
/// classifier prompt. `--model` is still accepted and echoed so the surface
/// matches.
fn critique_rules(args: &CritiqueArgs) -> i32 {
    let rules = user_auto_mode_rules();
    let has_custom = rules.as_ref().is_some_and(has_custom_rules);
    if !has_custom {
        println!(
            "No custom auto mode rules found.\n\n\
             Add rules to your settings file under autoMode.{{allow, soft_deny, hard_deny, environment}}.\n\
             Run `lingxi-cli auto-mode defaults` to see the default rules for reference."
        );
        return SUCCESS;
    }
    let value = rules.unwrap_or(Value::Null);
    let findings = permission::classifier::critique_rules(&value);
    if let Some(model) = args.model.as_deref() {
        println!("Model override: {model}");
    }
    println!("Auto-mode critique");
    for finding in findings {
        println!("- {finding}");
    }
    SUCCESS
}

/// One-line hint for a bare `auto-mode` invocation (defensive — clap normally
/// prints full help first).
fn print_help_hint() {
    eprintln!("Inspect or reset auto mode classifier configuration");
    eprintln!();
    eprintln!("Commands:");
    eprintln!("  config     Print the effective auto mode config as JSON");
    eprintln!("  critique   Get AI feedback on your custom auto mode rules");
    eprintln!("  defaults   Print the default auto mode rules as JSON");
    eprintln!("  reset      Reset auto mode configuration to the shipped defaults");
}

#[cfg(test)]
mod tests {
    // ---- `critique` reads the USER's rules, not the shipped defaults --------

    #[test]
    fn a_non_empty_section_counts_as_custom_rules() {
        for k in ["allow", "soft_deny", "hard_deny", "environment"] {
            let v = serde_json::json!({ k: ["Some Rule: text"] });
            assert!(super::has_custom_rules(&v), "{k} must count");
        }
    }

    #[test]
    fn empty_arrays_are_not_custom_rules() {
        // A present-but-empty section would otherwise critique nothing and
        // report success, which reads as "your rules are fine".
        let v = serde_json::json!({ "allow": [], "soft_deny": [], "environment": [] });
        assert!(!super::has_custom_rules(&v));
    }

    #[test]
    fn an_absent_or_unrecognized_auto_mode_is_not_custom_rules() {
        assert!(!super::has_custom_rules(&serde_json::json!({})));
        assert!(!super::has_custom_rules(&serde_json::json!("nonsense")));
        // A non-array section is not a rule list.
        assert!(!super::has_custom_rules(
            &serde_json::json!({ "allow": "x" })
        ));
    }

    use super::*;

    #[test]
    fn embedded_rules_parse() {
        let value = default_rules_value().expect("embedded defaults parse");
        assert!(value
            .get("allow")
            .and_then(serde_json::Value::as_array)
            .is_some());
        assert!(value
            .get("soft_deny")
            .and_then(serde_json::Value::as_array)
            .is_some());
        let soft_deny = value["soft_deny"].as_array().unwrap();
        assert_eq!(soft_deny.len(), 72);
        assert!(soft_deny[42]
            .as_str()
            .unwrap()
            .starts_with("Unrequested Artifact Publish [named+specifics"));
        assert!(value
            .get("hard_deny")
            .and_then(serde_json::Value::as_array)
            .is_some());
    }

    #[test]
    fn defaults_keep_the_captured_json_bytes_and_filter_string_rules() {
        let mut value = default_rules_value().unwrap();
        assert_eq!(
            format!("{}\n", serde_json::to_string_pretty(&value).unwrap()),
            DEFAULT_RULES_JSON
        );
        filter_rules_by_label(&mut value, "git");
        assert_eq!(value["allow"].as_array().unwrap().len(), 1);
        assert_eq!(value["soft_deny"].as_array().unwrap().len(), 1);
        assert!(value["allow"][0]
            .as_str()
            .unwrap()
            .starts_with("Git Push Destination:"));
        let mut value = default_rules_value().unwrap();
        filter_rules_by_label(&mut value, "org");
        assert_eq!(value["environment"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn config_expands_defaults_once_and_keeps_empty_sections() {
        let mut value = default_rules_value().unwrap();
        let overrides = serde_json::json!({
            "allow": ["before", "$defaults", "after", "$defaults"],
            "soft_deny": [], "environment": ["sample"]
        });
        apply_configured_rules(&mut value, &overrides);
        assert_eq!(value["allow"].as_array().unwrap().len(), 18);
        assert_eq!(value["allow"][0], "before");
        assert_eq!(value["allow"][17], "after");
        assert_eq!(value["soft_deny"].as_array().unwrap().len(), 72);
        assert_eq!(value["environment"], serde_json::json!(["sample"]));
    }

    #[tokio::test]
    async fn critique_succeeds() {
        let code = run(&Cli {
            command: Some(Sub::Critique(CritiqueArgs { model: None })),
        })
        .await;
        assert_eq!(code, SUCCESS);
    }

    fn settings_path() -> (tempfile::TempDir, std::path::PathBuf) {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("settings.json");
        (tmp, path)
    }

    #[test]
    fn reset_missing_settings_is_already_default() {
        let (_tmp, path) = settings_path();
        // No file on disk → already at defaults, success, no file created.
        let code = reset_auto_mode(&path, true, || panic!("confirm must not run"));
        assert_eq!(code, SUCCESS);
        assert!(!path.exists());
    }

    #[test]
    fn reset_settings_without_automode_is_already_default() {
        let (_tmp, path) = settings_path();
        std::fs::write(&path, r#"{"model":"opus"}"#).unwrap();
        let code = reset_auto_mode(&path, true, || panic!("confirm must not run"));
        assert_eq!(code, SUCCESS);
        // File untouched (still exactly what we wrote — no rewrite).
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            r#"{"model":"opus"}"#
        );
    }

    #[test]
    fn reset_removes_automode_and_preserves_other_keys() {
        let (_tmp, path) = settings_path();
        std::fs::write(
            &path,
            r#"{"model":"opus","autoMode":{"allow":["x"],"soft_deny":[]}}"#,
        )
        .unwrap();
        let code = reset_auto_mode(&path, true, || panic!("confirm skipped by --yes"));
        assert_eq!(code, SUCCESS);
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert!(v.get("autoMode").is_none());
        assert_eq!(v["model"], serde_json::json!("opus"));
    }

    #[test]
    fn reset_declined_leaves_automode_intact() {
        let (_tmp, path) = settings_path();
        let original = r#"{"autoMode":{"allow":["x"]}}"#;
        std::fs::write(&path, original).unwrap();
        // Not --yes, confirm returns false → aborts, file untouched.
        let code = reset_auto_mode(&path, false, || false);
        assert_eq!(code, RUNTIME_ERROR);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), original);
    }

    #[test]
    fn reset_confirmed_removes_automode() {
        let (_tmp, path) = settings_path();
        std::fs::write(&path, r#"{"autoMode":{"allow":["x"]}}"#).unwrap();
        let code = reset_auto_mode(&path, false, || true);
        assert_eq!(code, SUCCESS);
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert!(v.get("autoMode").is_none());
    }

    #[test]
    fn reset_invalid_json_errors_without_overwrite() {
        let (_tmp, path) = settings_path();
        std::fs::write(&path, "{ broken").unwrap();
        let code = reset_auto_mode(&path, true, || panic!("confirm must not run"));
        assert_eq!(code, RUNTIME_ERROR);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{ broken");
    }

    #[test]
    fn describe_entries_arrays_and_scalars_and_unrecognized() {
        let section = serde_json::json!({
            "allow": ["a", "b"],
            "soft_deny": ["c"],
            "useAutoModeDuringPlan": true,
        });
        let mut lines = describe_auto_mode_entries(&section);
        lines.sort();
        assert_eq!(
            lines,
            vec![
                "allow (2 entries)".to_string(),
                "soft_deny (1 entry)".to_string(),
                "useAutoModeDuringPlan".to_string(),
            ]
        );
        assert_eq!(
            describe_auto_mode_entries(&serde_json::json!("nope")),
            vec!["autoMode (unrecognized value)".to_string()]
        );
    }

    /// `--label` keeps only rules whose label starts with the prefix, and the
    /// match is case-insensitive (the oracle says so explicitly).
    #[test]
    fn label_filter_keeps_matching_rules_case_insensitively() {
        let mut v = serde_json::json!({
            "allow": [
                { "label": "Git read", "rule": "a" },
                { "label": "git write", "rule": "b" },
                { "label": "npm", "rule": "c" }
            ]
        });
        filter_rules_by_label(&mut v, "git");
        let allow = v["allow"].as_array().unwrap();
        assert_eq!(allow.len(), 2, "both git labels survive: {allow:?}");
    }

    /// A rule with NO label never matches a prefix filter — it has nothing to
    /// match against, and silently keeping it would make the filter look
    /// broken.
    #[test]
    fn label_filter_drops_unlabelled_rules() {
        let mut v = serde_json::json!({ "allow": [ { "rule": "a" } ] });
        filter_rules_by_label(&mut v, "git");
        assert!(v["allow"].as_array().unwrap().is_empty());
    }

    /// The surrounding OBJECT shape survives, so the output is still a valid
    /// rules document a caller can pipe into settings — not a flat list.
    #[test]
    fn label_filter_preserves_the_document_shape() {
        let mut v = serde_json::json!({
            "environment": { "x": 1 },
            "allow": [ { "label": "git", "rule": "a" } ],
            "hard_deny": [ { "label": "npm", "rule": "b" } ]
        });
        filter_rules_by_label(&mut v, "git");
        assert!(v.get("environment").is_some(), "non-rule sections stay");
        assert_eq!(v["allow"].as_array().unwrap().len(), 1);
        assert!(
            v["hard_deny"].as_array().unwrap().is_empty(),
            "a section with no match becomes empty, not absent"
        );
    }
}
