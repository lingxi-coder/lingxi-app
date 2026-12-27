use super::*;
use std::fs;

fn target(root: &Path) -> ValidateArgs {
    ValidateArgs {
        json: true,
        strict: false,
        profile: None,
        path: root.display().to_string(),
    }
}

fn put(root: &Path, file: &str, data: &str) {
    let path = root.join(file);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, data).unwrap();
}

#[tokio::test]
async fn native_358_mcp_report_matches_json_and_text_bytes() {
    // Captured from 2.1.358 with an empty home. Only the temp path changes.
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let manifest = Path::new(branding::CLAUDE_PLUGIN_MANIFEST_DIR).join("plugin.json");
    put(
        &root,
        manifest.to_str().unwrap(),
        include_str!("fixtures/manifest.json"),
    );
    let result = report(&target(&root)).await;
    let json = format!("{result:#}\n");
    let text = render::text(&result);
    let path = root.join(manifest);
    assert_eq!(
        json,
        include_str!("fixtures/mcp-2.1.358.json")
            .replace(r#""$MANIFEST""#, &serde_json::to_string(&path).unwrap())
    );
    assert_eq!(
        text,
        include_str!("fixtures/mcp-2.1.358.txt")
            .replace("$MANIFEST", &path.display().to_string())
            .replace("$ROOT", &root.display().to_string())
    );
    assert!(!json.contains("token=abc"));
}

#[tokio::test]
async fn validation_hides_shell_arguments_and_url_fallbacks() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let manifest = format!("{}/plugin.json", branding::CLAUDE_PLUGIN_MANIFEST_DIR);
    put(
        root,
        &manifest,
        r#"{
        "name":"demo",
        "mcpServers":{
            "local":{"command":"sh","args":["-c","runner --token private-arg"]},
            "web":{"type":"http","url":"https://example.test/mcp/${TOKEN:-private-url}"}
        }
    }"#,
    );
    let result = report(&target(root)).await;
    assert_eq!(result["success"], true);
    assert_eq!(result["provides"]["mcpServers"][0]["args"][1], "[REDACTED]");
    assert!(!result.to_string().contains("private-"));
    assert!(!render::text(&result).contains("private-"));
}

#[tokio::test]
async fn profile_strict_and_schema_failures_have_independent_verdicts() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let mut args = target(root);
    assert_eq!(report(&args).await["success"], false);
    let native = format!("{}/plugin.json", branding::PLUGIN_MANIFEST_DIR);
    let imported = format!("{}/plugin.json", branding::CLAUDE_PLUGIN_MANIFEST_DIR);
    put(root, &imported, r#"{"name":"imported"}"#);
    assert_eq!(report(&args).await["success"], true);
    args.strict = true;
    assert_eq!(report(&args).await["success"], false);
    args.strict = false;
    args.profile = Some("directory".to_string());
    let refused = report(&args).await;
    assert_eq!(refused["success"], false);
    assert_eq!(
        refused["directory"]["findings"][0]["code"],
        "README_MISSING"
    );
    put(root, "README.md", &"word ".repeat(45));
    put(root, "LICENSE", "test");
    assert_eq!(report(&args).await["success"], true);
    args.profile = None;
    put(
        root,
        &native,
        r#"{"name":"native","mcpServers":{"invalid":{"type":"http","url":42}}}"#,
    );
    let invalid = report(&args).await;
    assert!(invalid["target"].as_str().unwrap().ends_with(&native));
    assert_eq!(
        invalid["manifest"]["errors"],
        json!([{"path":"mcpServers","message":"Invalid input","code":null}])
    );
    assert_eq!(invalid["manifest"]["warnings"], json!([]));
    assert_eq!(invalid["success"], false);
    assert!(invalid["provides"].is_null());
}

#[tokio::test]
async fn validate_server_sources_once_and_never_expose_expanded_values() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let native = format!("{}/plugin.json", branding::PLUGIN_MANIFEST_DIR);
    put(
        root,
        &native,
        r#"{"name":"local","mcpServers":["./file.json","./file.json",{"a":{"command":"${HOME}/tool","env":{"TEST":"hidden"}}}]}"#,
    );
    put(
        root,
        "file.json",
        r#"{"mcpServers":{"b":{"type":"http","url":"https://user:password@example.org:8321/path?token=secret#fragment","headers":{"Authorization":"Private"}}}}"#,
    );
    put(root, ".mcp.json", r#"{"c":{"command":"d"}} "#);
    let result = report(&target(root)).await;
    assert_eq!(
        result["provides"]["mcpServers"],
        json!([
            {"name":"a","type":"stdio","target":"${HOME}/tool","args":[]},
            {"name":"b","type":"http","target":"https://example.org:8321/path"},
            {"name":"c","type":"stdio","target":"d","args":[]}
        ])
    );
    assert_eq!(
        result["runs"]["mcpServerEnv"],
        json!([{"name":"a","env":["TEST"]}])
    );
    for secret in ["password", "Private", "token=secret", "hidden"] {
        assert!(!result.to_string().contains(secret));
    }
    put(
        root,
        "file.json",
        r#"{"mcpServers":{"b":{"type":"http","url":4},"ok":{"command":"a"}}}"#,
    );
    let invalid = report(&target(root)).await;
    assert_eq!(invalid["success"], false);
    assert_eq!(invalid["manifest"]["errors"], json!([]));
    assert_eq!(
        invalid["contents"][0]["errors"][0]["path"],
        "mcpServers.b.url"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn symlinked_native_metadata_cannot_fall_through_to_an_imported_manifest() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let imported = format!("{}/plugin.json", branding::CLAUDE_PLUGIN_MANIFEST_DIR);
    put(root, &imported, r#"{"name":"imported"}"#);
    let native = root.join(branding::PLUGIN_MANIFEST_DIR);
    fs::create_dir_all(&native).unwrap();
    std::os::unix::fs::symlink(root.join(imported), native.join("plugin.json")).unwrap();
    let result = report(&target(root)).await;
    assert_eq!(result["success"], false);
    assert!(result["manifest"]["errors"][0]["message"]
        .as_str()
        .unwrap()
        .contains("Symlinked"));
}

#[tokio::test]
async fn config_references_are_scoped_to_the_declaring_server() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let file = format!("{}/plugin.json", branding::CLAUDE_PLUGIN_MANIFEST_DIR);
    put(
        root,
        &file,
        r#"{
        "name":"demo",
        "channels":[{"server":"first","userConfig":{"key":{"type":"string","title":"First","description":"Value"}}}],
        "mcpServers":{
            "first":{"command":"echo","args":["${user_config.key}"]},
            "second":{"type":"http","url":"https://example.org/","headers":{"Authorization":"Bearer ${user_config.key}"}}
        }
    }"#,
    );
    let invalid = report(&target(root)).await;
    assert_eq!(invalid["success"], false);
    assert_eq!(
        invalid["manifest"]["errors"][0]["path"],
        "mcpServers.second.headers.Authorization"
    );
    assert_eq!(array(&invalid["manifest"]["errors"]).len(), 1);
}

#[tokio::test]
async fn incomplete_catalog_checks_do_not_silently_succeed() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let sources: Vec<_> = (0..17)
        .map(|i| {
            let file = format!("m{i}.json");
            put(root, &file, "{}");
            format!("./{file}")
        })
        .collect();
    put(
        root,
        &format!("{}/plugin.json", branding::PLUGIN_MANIFEST_DIR),
        &json!({
            "name":"demo","mcpServers":sources,"license":"MIT"
        })
        .to_string(),
    );
    put(root, "README.md", &"word ".repeat(45));
    let mut args = target(root);
    assert_eq!(report(&args).await["success"], true);
    args.profile = Some("directory".into());
    let result = report(&args).await;
    assert_eq!(result["success"], false);
    assert_eq!(result["directory"]["incomplete"], true);
    assert_eq!(result["contents"][0]["warnings"][0]["path"], "directory");
    assert!(result["provides"].is_null());
}

#[tokio::test]
async fn directory_icon_checks_and_style_names_come_from_the_files() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let meta = branding::CLAUDE_PLUGIN_MANIFEST_DIR;
    put(
        root,
        &format!("{meta}/plugin.json"),
        r#"{"name":"demo","version":"1.0.0","description":"Test","author":{"name":"test"},"license":"MIT"}"#,
    );
    put(root, "README.md", &"word ".repeat(48));
    put(
        root,
        "output-styles/blue.md",
        "---\nname: Blue\n---\nstyle\n",
    );
    put(
        root,
        &format!("{meta}/icon.svg"),
        "<svg><script>example</script></svg>",
    );
    let mut args = target(root);
    args.strict = true;
    args.profile = Some("directory".into());
    let invalid = report(&args).await;
    assert_eq!(invalid["directory"]["findings"][0]["code"], "ICON_INVALID");
    assert_eq!(invalid["success"], false);
    assert_eq!(invalid["provides"]["outputStyles"], json!(["demo:Blue"]));
    put(
        root,
        &format!("{meta}/icon.svg"),
        "<svg><circle r=\"1\"/></svg>",
    );
    assert_eq!(report(&args).await["success"], true);
}

#[tokio::test]
async fn imported_inline_hooks_use_event_names_without_a_second_wrapper() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let data = r#"{"name":"demo","hooks":{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"echo hi"}]}]}}}"#;
    put(
        root,
        &format!("{}/plugin.json", branding::CLAUDE_PLUGIN_MANIFEST_DIR),
        data,
    );
    let imported = report(&target(root)).await;
    assert_eq!(imported["manifest"]["warnings"][0]["path"], "hooks");
    assert_eq!(imported["provides"]["hooks"], json!([]));
    put(
        root,
        &format!("{}/plugin.json", branding::PLUGIN_MANIFEST_DIR),
        data,
    );
    let native = report(&target(root)).await;
    assert_eq!(native["provides"]["hooks"][0]["event"], "SessionStart");
}
