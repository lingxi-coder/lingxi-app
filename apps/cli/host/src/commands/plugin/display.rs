//! Render authored declarations only. Secret-bearing fields may keep a
//! literal reference, never a fallback value or an expanded credential.
pub(super) use crate::commands::mcp::display_command as command;
use crate::commands::mcp::{
    contains_fallback, credential_name, credential_value, redact_diagnostic_urls, visible_endpoint,
};
use serde_json::Value;
use std::sync::LazyLock;

const HIDDEN: &str = "[REDACTED]";

fn reference(value: &str) -> bool {
    static TEMPLATE: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"(?i)^(?:(?:Bearer|Basic|Token) +)?\$\{[a-z_][a-z0-9_.]*\}$")
            .expect("constant template pattern")
    });
    TEMPLATE.is_match(value)
}

pub(super) fn endpoint(raw: &str) -> String {
    if contains_fallback(raw) {
        return HIDDEN.into();
    }
    visible_endpoint(raw)
}

fn protected(value: &str) -> &str {
    if reference(value.trim()) {
        value
    } else {
        HIDDEN
    }
}

pub(super) fn variables(fields: &Value) -> Value {
    let Some(map) = fields.as_object() else {
        return Value::Null;
    };
    Value::Object(
        map.iter()
            .map(|(name, value)| {
                let text = value.as_str().unwrap_or_default();
                let safe =
                    if credential_name(name) || credential_value(text) || contains_fallback(text) {
                        protected(text).to_string()
                    } else {
                        redact_diagnostic_urls(text)
                    };
                (name.clone(), safe.into())
            })
            .collect(),
    )
}

pub(super) fn args(values: &Value) -> Value {
    let mut hide_next = false;
    let result = values
        .as_array()
        .into_iter()
        .flatten()
        .map(|arg| {
            let raw = arg.as_str().unwrap_or_default();
            if std::mem::take(&mut hide_next) {
                return Value::from(protected(raw));
            }
            if contains_fallback(raw) {
                return Value::from(HIDDEN);
            }
            // A single argv element can be an entire shell script, e.g. the
            // string after `sh -c`. Never copy its prefix up to a later '='.
            if raw.contains(char::is_whitespace) {
                if reference(raw.trim()) {
                    return Value::from(raw);
                }
                return Value::from(command(raw));
            }
            if let Some((name, value)) = raw.split_once(['=', ':']) {
                if credential_name(name) || credential_value(value) {
                    return Value::from(format!("{}{}", &raw[..=name.len()], protected(value)));
                }
            } else if raw.starts_with('-') && credential_name(raw) {
                hide_next = true;
            }
            if credential_value(raw) {
                return Value::from(protected(raw));
            }
            Value::from(redact_diagnostic_urls(raw))
        })
        .collect();
    Value::Array(result)
}
