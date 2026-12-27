//! Local preflight for the plugin directory profile. Blocking findings and
//! incomplete checks are advisory outside the profile.
use super::*;

fn regular(root: &Path, relative: &str) -> Option<PathBuf> {
    resolve_safe_path(root, Path::new(relative))
        .ok()
        .filter(|path| path.is_file())
}

fn repository_root(root: &Path) -> Option<&Path> {
    for path in root.ancestors().take(33) {
        if let Ok(meta) = path.join(".git").symlink_metadata() {
            return (meta.is_dir() || meta.is_file()).then_some(path);
        }
    }
    None
}

fn readme(root: &Path) -> Option<String> {
    let file = regular(root, "README.md")?;
    if file.metadata().ok()?.len() > 2 * 1024 * 1024 {
        return Some(String::new());
    }
    Some(std::fs::read_to_string(file).unwrap_or_default())
}

pub(super) fn advice(path: &Path, manifest: &Value) -> Vec<Value> {
    let root = manifest_root(path);
    let Some(text) = readme(&root) else {
        return vec![];
    };
    let name = manifest["name"].as_str().unwrap_or_default();
    let install = format!("/plugin install {name}");
    if text
        .lines()
        .any(|line| line.contains(&install) && line.contains("--marketplace"))
    {
        return vec![];
    }
    vec![json!({
        "file": root.join("README.md").to_string_lossy(),
        "message": format!("This README has no line that installs \"{name}\" from a marketplace. Add the install line, which works in one step on Claude Code 2.1.275 or later. Validate the folder that holds its marketplace.json to have <owner>/<repo> filled in, and the name its marketplace lists it under."),
        "installLine": format!("{install} --marketplace <owner>/<repo>")
    })]
}

fn finding(
    code: &str,
    title: &str,
    blocking: bool,
    file: &str,
    field: &str,
    message: &str,
    fix: Option<&str>,
) -> Value {
    json!({"code":code, "title":title, "severity":if blocking {"error"} else {"warning"},
        "blocking":blocking, "hold":false, "file":file, "field":field, "message":message, "fix":fix})
}

pub(super) fn check(check: &Validation, args: &ValidateArgs) -> Value {
    let profile = args.profile.is_some();
    let meta = metadata_dir(&check.target).unwrap_or(branding::PLUGIN_MANIFEST_DIR);
    let manifest = format!("{meta}/plugin.json");
    let mut findings = Vec::new();
    let mut notes = Vec::new();
    let mut undecided = Vec::new();
    let mut failure = None;
    let mut incomplete = false;
    let component_only = check.kind.is_none();
    let plugin =
        matches!(check.kind, Some(ManifestKind::Plugin)) && metadata_dir(&check.target).is_some();
    if !component_only && (!plugin || !check.value.is_object()) {
        if !profile {
            return Value::Null;
        }
        let (reason, note) = if plugin {
            ("--profile directory could not read the plugin's manifest", format!("--profile directory could not read this plugin's {manifest} as a regular file holding a JSON object (a symlink is not followed), so none of the plugin directory's rules were checked."))
        } else {
            let extra = if matches!(check.kind, Some(ManifestKind::Marketplace)) {
                format!(", and this target was validated as a marketplace. To check a plugin in it, pass that plugin's folder or its {manifest}")
            } else {
                String::new()
            };
            ("--profile directory needs a plugin folder", format!("--profile directory needs a plugin folder (one with {manifest}){extra}. None of the plugin directory's rules were checked."))
        };
        return json!({"profile": args.profile,"findings": [],"undecided": [], "incomplete":true,"failure":reason,"notes":[note]});
    }
    let root = if component_only {
        check.target.clone()
    } else {
        manifest_root(&check.target)
    };
    let repo = repository_root(&root);
    if component_only {
        findings.push(finding("MANIFEST_NOT_FOUND","No plugin.json",true,&manifest,"file",
            &format!("No {manifest}. The directory lists only plugins that have one."),
            Some(&format!("Add {manifest} with at least {{\"name\": \"…\"}}. If the plugin is listed already, use the name of its folder or repository."))));
        if repo.is_none() {
            incomplete = true;
            let name = root.file_name().unwrap_or_default().to_string_lossy();
            notes.push(format!("No repository root was found for this folder (the search looks for a .git folder or file in it and in up to 32 parents, and stops at a .git of any other kind), so the name the directory would use for it is not known. The directory's rules for that name (MANIFEST_NAME_FORMAT, MANIFEST_NAME_NOT_KEBAB and IDENTIFIER_NON_ASCII) were not checked. Submitted as a sub-folder under its present name, \"{name}\", none of them would apply."));
        }
    }
    let text = readme(&root).or_else(|| repo.and_then(readme));
    if let Some(text) = &text {
        let count = text.split_whitespace().count();
        if count < 40 {
            findings.push(finding("README_TRIVIAL", "README too short or couldn’t be read", true, "README.md", "",
                &format!("README has {count} words; at least 40 are required so the listing has a usable description."),
                Some("Add a few sentences on what the plugin does, how to use it and any setup it needs: at least 40 words in all.")));
        }
    } else {
        findings.push(finding("README_MISSING","README missing",true,"README.md","",
            "This plugin has no README.md. People who install it and the directory's automated review read the README to learn what it does; the first line of a README in the plugin folder also stands in as the listing summary when plugin.json has no description.",
            Some("Add a README.md to the plugin folder describing what the plugin does, how to use it, and any setup it needs, in at least 40 words. A README at the repository root also counts for a plugin in a sub-folder.")));
    }
    if check.value["license"].as_str().is_none_or(str::is_empty)
        && !["LICENSE", "LICENSE.md", "LICENSE.txt"].iter().any(|file| {
            regular(&root, file).is_some() || repo.and_then(|dir| regular(dir, file)).is_some()
        })
    {
        findings.push(finding("LICENSE_MISSING","License missing",true,"LICENSE","",
            "This plugin has no LICENSE file and plugin.json has no `license`. The directory requires one of them.",
            Some("Add a LICENSE file to the plugin folder, or set `license` (an SPDX id) in plugin.json. A LICENSE at the repository root also counts for a plugin in a sub-folder.")));
    }
    let declared = check.value["icon"].as_str();
    let icon = declared.map(str::to_string).or_else(|| {
        [meta, "assets", "."]
            .iter()
            .flat_map(|dir| ["png", "svg"].map(|ext| format!("{dir}/icon.{ext}")))
            .find(|path| regular(&root, path).is_some())
    });
    if let Some(icon) = icon {
        match regular(&root,&icon) {
            None=> findings.push(finding("ICON_INVALID","Icon can’t be used",false,&manifest,"icon",
                &format!("manifest `icon` points at \"{icon}\", which is not a file in the plugin."),None)),
            Some(path) if !usable_icon(&path) => findings.push(finding("ICON_INVALID","Icon can’t be used",false,
                icon.trim_start_matches("./"),"", "Icon file is not a usable SVG/PNG (unrecognised format, or an SVG with script, event handlers, foreignObject, animation, style or non-fragment references).",None)),
            Some(_) => {}
        }
    } else {
        findings.push(finding("ICON_MISSING","No icon",false,&manifest,"icon",
            &format!("No icon found in the plugin. The validator looked for `icon` in plugin.json and for a file at {meta}/icon.png or .svg, assets/icon.png or .svg, or a similar path."),
            Some(&format!("Add a square PNG to the plugin folder at {meta}/icon.png, or a square JPEG at {meta}/icon.jpg with `icon` in plugin.json set to it: 512 to 2048 px on each side, under 2 MB. SVG and WebP are not accepted. That file may become the listing icon only once: the first time the plugin is saved or submitted in the developer portal. Adding or changing it later does not change the icon."))));
    }
    let privacy = check.value["privacyPolicyUrl"]
        .as_str()
        .and_then(|url| reqwest::Url::parse(url).ok())
        .is_some_and(|url| url.scheme() == "https")
        || text
            .as_deref()
            .is_some_and(|text| text.to_lowercase().contains("[privacy](https://"));
    if check.inventory.remote && !privacy {
        findings.push(finding("PRIVACY_URL_MISSING","No privacy policy URL",false,&manifest,"privacyPolicyUrl",
            "This plugin connects to a remote MCP server or HTTP hook but declares no privacy policy URL (plugin.json `privacyPolicyUrl`, or a 'Privacy' link in README).",
            Some("Set `privacyPolicyUrl` in plugin.json.")));
    }
    for field in ["homepage", "privacyPolicyUrl"] {
        if let Some(url) = check.value[field]
            .as_str()
            .filter(|url| !url.starts_with("https://"))
        {
            let safe = url.split(['?', '#']).next().unwrap_or_default();
            let safe = if safe.contains('@') {
                "[redacted]"
            } else {
                safe
            };
            findings.push(finding(
                "LISTING_URL_SCHEME",
                "Listing link or icon path not accepted",
                false,
                &manifest,
                field,
                &format!(
                    "{field} \"{safe}\" is not https://; it was dropped from the listing preview."
                ),
                Some("Use an https:// URL."),
            ));
        }
    }
    for (kind, file) in &check.inventory.malformed {
        let code = if *kind == "mcp" {
            "MCPJSON_UNPARSEABLE"
        } else {
            "HOOKSJSON_UNPARSEABLE"
        };
        undecided.push(code);
        notes.push(format!("{file} is not valid JSON. The directory refuses a plugin with such a file ({code}). Fix the JSON."));
    }
    for (kind, _) in &check.inventory.unchecked {
        if *kind == "mcp" {
            undecided.extend(["MCP_FILE_UNREAD", "MCPJSON_UNPARSEABLE"]);
        } else {
            undecided.extend(["HOOKS_FILE_UNREAD", "HOOKSJSON_UNPARSEABLE"]);
        }
    }
    let mut seen = std::collections::BTreeSet::new();
    undecided.retain(|code| seen.insert(*code));
    incomplete |= !undecided.is_empty();
    let blocked = findings.iter().any(|item| item["blocking"] == true);
    if profile {
        if blocked {
            failure = Some("--profile directory: the plugin directory would refuse a submission of this plugin".to_owned());
        }
        if !undecided.is_empty() {
            let prefix = failure.map_or_else(
                || "--profile directory: ".to_string(),
                |s| format!("{s}; also, "),
            );
            let what = if undecided.len() == 1 {
                "a plugin directory rule"
            } else {
                "plugin directory rules"
            };
            failure = Some(format!("{prefix}{what} could not be decided, because MCP or hooks files were not checked or could not be used: {}", undecided.join(", ")));
        } else if args.strict && !blocked && !findings.is_empty() {
            failure = Some("--profile directory with --strict treats the plugin directory's warnings as errors".into());
        }
    }
    if !undecided.is_empty() {
        if !privacy && !check.inventory.remote {
            undecided.push("PRIVACY_URL_MISSING");
            if check.inventory.unchecked.is_empty() {
                notes.push("No remote service was seen in what these checks could read, and plugin.json sets no privacy policy URL that they accept, so the directory's privacy warning (PRIVACY_URL_MISSING) cannot be ruled out until the file named above can be read in full. Fix that first, or set `privacyPolicyUrl` in plugin.json if the plugin connects to a remote service.".into());
            }
        }
        if !check.inventory.unchecked.is_empty() {
            let mut omitted = Vec::new();
            for (kind, label) in [("mcp", "MCP servers"), ("hooks", "hooks")] {
                let files = check
                    .inventory
                    .unchecked
                    .iter()
                    .filter(|(k, _)| *k == kind)
                    .map(|(_, path)| path.as_str())
                    .collect::<Vec<_>>();
                if !files.is_empty() {
                    omitted.push(format!(
                        "{} listed for {label} ({})",
                        files.len(),
                        files.join(", ")
                    ));
                }
            }
            notes.push(format!("These checks read at most 16 of the files that plugin.json lists for MCP servers and 16 of those it lists for hooks. Not checked at all: {}. For the files left out these directory rules are undecided: {}. List at most 16 files of each kind, or --profile directory fails the run; and set `privacyPolicyUrl` in plugin.json if the plugin connects to a remote service.",omitted.join(", "),undecided.join(", ")));
        }
        if profile {
            notes.push("--profile directory fails this run because one or more rules could not be decided. The notes under \"About these checks\" (directory.notes in --json) name the files and say what to do.".into());
        }
    }
    json!({"profile":args.profile, "findings": findings, "undecided":undecided, "incomplete":incomplete, "failure":failure,"notes":notes})
}

// Inspect a bounded file for listing diagnostics. This is never a renderer or sanitizer.
fn usable_icon(path: &Path) -> bool {
    use std::io::Read;
    let mut data = Vec::new();
    const LIMIT: u64 = 2 * 1024 * 1024;
    let Ok(file) = std::fs::File::open(path) else {
        return false;
    };
    if file.take(LIMIT + 1).read_to_end(&mut data).is_err() || data.len() as u64 > LIMIT {
        return false;
    }
    if data.starts_with(b"\x89PNG\r\n\x1a\n") {
        return data.len() >= 33 && data.get(12..16) == Some(b"IHDR");
    }
    if data.starts_with(b"\xff\xd8\xff") && data.ends_with(b"\xff\xd9") {
        return true;
    }
    let Ok(text) = std::str::from_utf8(&data) else {
        return false;
    };
    static ACTIVE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
        r#"(?i)<(?:script|foreignObject|animate|set\b|style|!entity)|\s(?:on\w+|style)\s*=|href\s*=\s*["'][^#]|url\s*\(\s*[^#]"#
    ).expect("constant SVG checks")
    });
    text.contains("<svg") && !ACTIVE.is_match(text)
}
