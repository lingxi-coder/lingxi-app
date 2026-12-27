//! `plugin configure` accepts values only on stdin, so they never land in
//! process arguments or command telemetry.
use super::*;
use serde_json::{Map, Value};
use std::io::Read;

#[derive(Debug, Clone, Args)]
pub struct ConfigureArgs {
    /// Output as JSON
    #[arg(long)]
    pub json: bool,

    /// Read option values from stdin as a JSON object of single-line strings.
    /// Options left out keep their values.
    #[arg(long)]
    pub values_stdin: bool,

    /// Installed plugin id (name@marketplace)
    #[arg(value_name = "plugin")]
    pub plugin: String,
}

const STDIN_LIMIT: u64 = 1_048_576;

fn read_values(reader: impl Read) -> Result<Map<String, Value>, &'static str> {
    const INVALID: &str = "The input on stdin isn't a JSON object of strings. Example: lingxi-cli plugin configure <plugin> --values-stdin < values.json";
    let mut bytes = Vec::new();
    reader
        .take(STDIN_LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| INVALID)?;
    if bytes.len() as u64 > STDIN_LIMIT {
        return Err("The JSON on stdin is over the limit of 1 MiB.");
    }
    let values: Map<String, Value> = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
    if values.values().all(Value::is_string) {
        Ok(values)
    } else {
        Err(INVALID)
    }
}

pub(super) async fn run(args: &ConfigureArgs) -> i32 {
    let values = if args.values_stdin {
        match read_values(std::io::stdin().lock()) {
            Ok(map) => Some(map),
            Err(error) => {
                eprintln!("{error}");
                return RUNTIME_ERROR;
            }
        }
    } else {
        None
    };
    let home = crate::run::lingxi_home_dir();
    let outcome = configuration_admin::plugin_install::configure_with_credential_factory(
        &args.plugin,
        &home,
        &scope_cwd(),
        values.as_ref(),
        || async {
            harness_runtime::desktop::build_shared_credential_stack(&home, false)
                .await
                .map(|stack| stack.credentials)
                .map_err(|_| "Failed to initialize plugin credential storage.".to_string())
        },
    )
    .await;
    let mut result = match outcome {
        Ok(result) => result,
        Err(error) => {
            eprintln!("{error}");
            return RUNTIME_ERROR;
        }
    };
    if args.json {
        project_schema(&mut result);
        println!("{result:#}");
    }
    if let Some(message) = result["refused"]["message"].as_str() {
        eprintln!("Failed to save configuration: {message}");
        return RUNTIME_ERROR;
    }
    if !args.json {
        println!("{}", text(&result));
    }
    SUCCESS
}

/// The inspector emits schema order regardless of the order in plugin.json.
/// A new text field starts blank. Only toggles start with a selected value.
fn project_schema(result: &mut Value) {
    let Some(schema) = result.get_mut("schema").and_then(Value::as_object_mut) else {
        return;
    };
    for field in schema.values_mut() {
        let ordered: Map<_, _> = [
            "type",
            "title",
            "description",
            "required",
            "default",
            "multiple",
            "sensitive",
            "min",
            "max",
        ]
        .into_iter()
        .filter_map(|name| field.get(name).map(|v| (name.to_string(), v.clone())))
        .collect();
        *field = Value::Object(ordered);
    }
    let unset = result["unconfigured"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    for key in unset.iter().filter_map(Value::as_str) {
        let field = &result["schema"][key];
        let input = if field["type"] == "boolean" && field["sensitive"] != true {
            field["default"].as_bool().unwrap_or(false).to_string()
        } else {
            String::new()
        };
        result["inputs"][key] = input.into();
    }
}

fn text(result: &Value) -> String {
    use std::fmt::Write;
    if let Some(saved) = result["saved"].as_array() {
        return if saved.is_empty() {
            "No configuration changes.".to_string()
        } else {
            format!(
                "Configuration saved. Restart {} to apply it.",
                branding::PRODUCT_NAME
            )
        };
    }
    let display = result["displayName"].as_str().unwrap_or_default();
    let id = result["pluginId"].as_str().unwrap_or_default();
    let Some(schema) = result["schema"].as_object().filter(|map| !map.is_empty()) else {
        return format!("{display} ({id}) has no options to set.");
    };
    let mut out = format!("Options for {display} ({id}):\n");
    for (key, field) in schema {
        let title = field["title"].as_str().unwrap_or(key);
        let required = if field["required"] == true {
            "required"
        } else {
            "optional"
        };
        let state = if result["configured"]
            .as_array()
            .is_some_and(|keys| keys.iter().any(|v| v == key.as_str()))
        {
            "set"
        } else {
            "not set"
        };
        let _ = writeln!(out, "  ❯ {key} — {title} ({required}, {state})");
    }
    let _ = write!(out,"\nSet values with /plugin configure <plugin> in {}, or pipe a JSON object to `lingxi-cli plugin configure <plugin> --values-stdin`.",branding::PRODUCT_NAME);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stdin_must_be_an_object_of_strings_and_errors_never_echo_input() {
        for invalid in ["[]", "null", r#"{"secret":42}"#, r#"{"secret":"private","#] {
            let error = read_values(invalid.as_bytes()).unwrap_err();
            assert!(!error.contains("private"));
        }
        assert_eq!(
            read_values(br#"{"test":"value"}"#.as_slice()).unwrap()["test"],
            "value"
        );
    }

    #[test]
    fn configure_stdin_is_bounded_even_after_a_valid_object() {
        let mut bytes = br#"{"token":"private"}"#.to_vec();
        bytes.resize(STDIN_LIMIT as usize, b' ');
        assert!(read_values(&bytes[..]).is_ok());
        bytes.push(b' ');
        assert_eq!(
            read_values(&bytes[..]).unwrap_err(),
            "The JSON on stdin is over the limit of 1 MiB."
        );
    }

    #[test]
    fn inspector_orders_fields_and_prefills_only_non_sensitive_toggles() {
        let mut report = serde_json::json!({
            "schema":{
                "limit":{"max":20,"title":"Limit","type":"number","default":2,"description":"How many?","min":1},
                "debug":{"type":"boolean"},
                "secret":{"type":"boolean","sensitive":true}
            },
            "inputs":{"limit":"2","debug":"","secret":""},
            "unconfigured":["limit","debug","secret"]
        });
        project_schema(&mut report);
        assert_eq!(
            report["schema"]["limit"].to_string(),
            r#"{"type":"number","title":"Limit","description":"How many?","default":2,"min":1,"max":20}"#
        );
        assert_eq!(
            report["inputs"],
            serde_json::json!({"limit":"","debug":"false","secret":""})
        );
    }

    #[test]
    fn summary_never_displays_option_values() {
        let result = serde_json::json!({
            "displayName":"Demo","pluginId":"demo@local",
            "schema":{"api_key":{"type":"string","title":"Key","sensitive":true,"required":true}},
            "inputs":{"api_key":"private"},"configured":["api_key"]
        });
        let out = text(&result);
        assert!(!out.contains("private"));
        assert!(out.contains("api_key — Key (required, set)"));
    }
}
