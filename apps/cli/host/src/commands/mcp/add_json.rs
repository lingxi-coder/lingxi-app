//! The argument and the bounded stdin form enter exactly the same validator.
//! Persistence still goes through the host's scoped, policy-checked writer.

use serde_json::Value;
use std::io::IsTerminal;
use tokio::io::AsyncReadExt;

const NO_STDIN: &str = "There is no JSON on stdin. Pipe it in, or pass it as the argument.";
const BAD_OBJECT: &str =
    "Invalid configuration: not a JSON object. Check its quotes, commas and braces.";
const UNKNOWN_TYPE: &str = r#"Invalid configuration: unknown "type". Use "stdio", "sse", "http" (or "streamable-http") or "ws"."#;
const STDIN_LIMIT: u64 = 1_048_576;

pub(super) async fn read(argument: &str, name: &str, scope: &str) -> Result<Value, String> {
    if argument != "-" {
        return parse(argument, name, scope);
    }
    if std::io::stdin().is_terminal() {
        return Err(NO_STDIN.into());
    }
    let mut bytes = Vec::new();
    tokio::io::stdin()
        .take(STDIN_LIMIT + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| NO_STDIN)?;
    if bytes.len() as u64 > STDIN_LIMIT {
        return Err("The JSON on stdin is over the limit of 1 MiB.".into());
    }
    let input = std::str::from_utf8(&bytes).map_err(|_| BAD_OBJECT)?.trim();
    if input.is_empty() {
        return Err(NO_STDIN.into());
    }
    parse(input, name, scope)
}

fn parse(raw: &str, name: &str, scope: &str) -> Result<Value, String> {
    let mut entry: Value = serde_json::from_str(raw).map_err(|_| BAD_OBJECT)?;
    let object = entry.as_object_mut().ok_or(BAD_OBJECT)?;
    if !object.contains_key("type") && !object.contains_key("command") {
        return Err(if object.contains_key("mcpServers") {
            r#"Invalid configuration: leave out the "mcpServers" wrapper and the server name. Pass only the settings inside them."#
        } else if object.contains_key("url") {
            r#"Invalid configuration: it has a "url" but no "type". Add "type": "http" (or "sse" / "ws")."#
        } else {
            r#"Invalid configuration: it needs a "command" for a local server, or a "type" and a "url" for a remote one."#
        }.into());
    }
    if object.get("type").and_then(Value::as_str) == Some("streamable-http") {
        object.insert("type".into(), "http".into());
    }
    let ty = match entry.get("type") {
        None => "stdio",
        Some(Value::String(ty)) => ty.as_str(),
        Some(Value::Null) => "stdio",
        _ => return Err(UNKNOWN_TYPE.into()),
    };
    match ty {
        "stdio" | "sse" | "http" | "ws" | "sdk" | "claudeai-proxy" => {}
        "sse-ide" | "ws-ide" if mcp::json_config::server_entry_shape_is_valid(&entry) => {}
        _ => return Err(UNKNOWN_TYPE.into()),
    }
    let mut issues = mcp::config_diagnostics::validation_issues(&entry, ty);
    if entry.get("type") == Some(&Value::Null) {
        issues.insert(0, r#"type: expected "stdio""#.into());
    }
    if !issues.is_empty() {
        return Err(format!("Invalid configuration: {}", issues.join(", ")));
    }
    match ty {
        "sdk" | "sse-ide" | "ws-ide" => {
            return Err(format!(
                r#"Cannot add MCP server "{name}": type "{ty}" servers are registered by the host application at runtime, not stored in configuration"#
            ))
        }
        "claudeai-proxy" => {
            return Err(format!(
                r#"Cannot add MCP server "{name}": type "claudeai-proxy" is used only by claude.ai connectors — connect the service at claude.ai/customize/connectors, or add it with type "http""#
            ))
        }
        _ => {}
    }
    // Only persist declared fields. Unknown top-level keys such as clientSecret
    // or authToken can otherwise leak into a project file even though the
    // runtime ignores them. Keep the LingXi gate and tool policy extensions.
    let stdio = ty == "stdio";
    let http_or_sse = matches!(ty, "http" | "sse");
    let object = entry.as_object_mut().expect("validated object");
    object.retain(|key, value| match key.as_str() {
        "type"
        | "timeout"
        | "alwaysLoad"
        | "bareElicitationCapability"
        | "disabled"
        | "tools"
        | "toolPermissions" => true,
        "role" => value.as_str() == Some("comms"),
        "args" | "env" | "command" => stdio,
        "url" | "headers" | "headersHelper" | "headers_helper" => !stdio,
        "oauth" | "discoveryCache" => http_or_sse,
        "request_timeout_ms" => http_or_sse && value.as_u64().is_some_and(|ms| ms > 0),
        _ => false,
    });
    if stdio {
        object.entry("args").or_insert_with(|| Value::Array(vec![]));
    }
    if let Some(tools) = object.get_mut("tools").and_then(Value::as_array_mut) {
        for tool in tools.iter_mut().filter_map(Value::as_object_mut) {
            tool.retain(|key, _| {
                matches!(
                    key.as_str(),
                    "name"
                        | "permission_policy"
                        | "permissionPolicy"
                        | "org_max_permission"
                        | "orgMaxPermission"
                )
            });
        }
    }
    if let Some(oauth) = object.get_mut("oauth").and_then(Value::as_object_mut) {
        // An OAuth client secret must never enter plaintext configuration.
        oauth.retain(|key, _| {
            matches!(
                key.as_str(),
                "clientId"
                    | "client_id"
                    | "callbackPort"
                    | "callback_port"
                    | "authServerMetadataUrl"
                    | "auth_server_metadata_url"
                    | "scopes"
                    | "xaa"
            )
        });
    }
    configuration_admin::mcp_admin::validate_single_server(scope, name, &entry)
        .map_err(|_| "Invalid configuration: : Invalid input")?;
    Ok(entry)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_before_writing_and_preserves_local_extensions() {
        let config = parse(
            r#"{"command":"echo","disabled":true,"env":{"A":"1"}}"#,
            "demo",
            "project",
        )
        .unwrap();
        assert_eq!(config["args"], serde_json::json!([]));
        assert_eq!(config["disabled"], true);
        let remote = parse(r#"{"type":"streamable-http","url":"http://localhost","oauth":{"clientId":"app","clientSecret":"private"}}"#, "remote", "user").unwrap();
        assert_eq!(remote["type"], "http");
        assert_eq!(remote["oauth"], serde_json::json!({"clientId":"app"}));
    }

    #[test]
    fn ignores_undeclared_credentials_without_dropping_tool_policy() {
        let entry = parse(r#"{
            "type":"http","url":"https://example.org","clientSecret":"private","apiKey":"private",
            "authToken":"private","role":"comms","oauth":{"client_id":"ok","client_secret":"private"},
            "tools":[{"name":"foo","permissionPolicy":"ask","password":"private"}],
            "toolPermissions":{"foo":"blocked"},"disabled":true
        }"#, "remote", "project").unwrap();
        assert_eq!(
            entry,
            serde_json::json!({
                "type":"http","url":"https://example.org","role":"comms","oauth":{"client_id":"ok"},
                "tools":[{"name":"foo","permissionPolicy":"ask"}],
                "toolPermissions":{"foo":"blocked"},"disabled":true
            })
        );
    }

    #[test]
    fn maps_schema_details_without_echoing_credential_values() {
        for (raw, expected) in [
            ("[]", BAD_OBJECT),
            (r#"{"type":"bogus"}"#, UNKNOWN_TYPE),
            (r#"{"mcpServers":{"a":{"command":"echo"}}}"#, r#"Invalid configuration: leave out the "mcpServers" wrapper and the server name. Pass only the settings inside them."#),
            (r#"{"url":"http://localhost"}"#, r#"Invalid configuration: it has a "url" but no "type". Add "type": "http" (or "sse" / "ws")."#),
            (r#"{"command":"","args":[false],"env":{"KEY":23}}"#, "Invalid configuration: command: Command cannot be empty, args.0: expected string, received boolean, env.KEY: expected string, received number"),
            (r#"{"type":"http","url":"x","oauth":{"clientId":2,"callbackPort":0}}"#, "Invalid configuration: oauth.clientId: expected string, received number, oauth.callbackPort: Too small: expected number to be >0"),
            (r#"{"type":"sdk","name":"x"}"#, r#"Cannot add MCP server "demo": type "sdk" servers are registered by the host application at runtime, not stored in configuration"#)
        ] {
            assert_eq!(parse(raw,"demo","user").unwrap_err(),expected);
        }
    }
}
