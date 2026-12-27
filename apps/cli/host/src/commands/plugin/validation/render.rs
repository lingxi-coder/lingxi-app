use super::*;
use std::fmt::Write;

fn string(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn plural(count: usize) -> &'static str {
    if count == 1 {
        ""
    } else {
        "s"
    }
}

pub(super) fn text(report: &Value) -> String {
    let mut out = String::new();
    let mut warnings = false;
    let mut errors = false;
    let target = string(&report["target"]);
    let manifest = &report["manifest"];
    if manifest.is_null() {
        let _ = writeln!(out, "Validating components in: {target}\n");
    }
    for file in std::iter::once(manifest)
        .chain(array(&report["contents"]))
        .filter(|item| !item.is_null())
    {
        let suffix = if std::ptr::eq(file, manifest) {
            " manifest"
        } else {
            ""
        };
        let _ = writeln!(
            out,
            "Validating {}{suffix}: {}\n",
            string(&file["type"]),
            string(&file["file"])
        );
        for (label, icon, found) in [("error", "✘", &mut errors), ("warning", "⚠", &mut warnings)]
        {
            let items = array(&file[format!("{label}s")]);
            if items.is_empty() {
                continue;
            }
            *found = true;
            let n = items.len();
            let _ = writeln!(out, "{icon} Found {n} {label}{}:\n", plural(n));
            for item in items {
                let _ = writeln!(
                    out,
                    "  ❯ {}: {}",
                    string(&item["path"]),
                    string(&item["message"])
                );
            }
            out.push('\n');
        }
    }
    for (key, title) in [("provides", "Provides"), ("runs", "Runs")] {
        let Some(sections) = report[key].as_object() else {
            continue;
        };
        if !sections.values().any(|value| !array(value).is_empty()) {
            continue;
        }
        let _ = writeln!(out, "{title}:\n");
        for (section, entries) in sections {
            for entry in array(entries) {
                let _ = write!(out, "  ❯ {section}: ");
                match section.as_str() {
                    "mcpServers" => {
                        let _ = write!(
                            out,
                            "{} {} {}",
                            string(&entry["name"]),
                            string(&entry["type"]),
                            string(&entry["target"])
                        );
                        if let Some(args) = entry.get("args") {
                            let _ = write!(out, " {args}");
                        }
                    }
                    "mcpServerEnv" | "lspServerEnv" => {
                        let _ = write!(out, "{} {}", string(&entry["name"]), entry["env"]);
                    }
                    "mcpHeadersHelpers" => {
                        let _ = write!(
                            out,
                            "{} {}",
                            string(&entry["name"]),
                            string(&entry["command"])
                        );
                    }
                    "lspServers" => {
                        let _ = write!(
                            out,
                            "{} {} {}",
                            string(&entry["name"]),
                            string(&entry["command"]),
                            entry["args"]
                        );
                    }
                    "hooks" => {
                        let _ = write!(out, "{}", string(&entry["event"]));
                        if let Some(matcher) = entry["matcher"].as_str() {
                            let _ = write!(out, " {matcher}");
                        }
                        let _ = write!(out, " {}", string(&entry["type"]));
                        if let Some(command) = entry.get("command") {
                            let _ = write!(out, " {command}");
                        }
                        if let Some(url) = entry["url"].as_str() {
                            let _ = write!(out, " {url}");
                        }
                    }
                    "monitors" => {
                        let _ = write!(out, "{} {}", string(&entry["name"]), entry["command"]);
                    }
                    _ => out.push_str(string(entry)),
                }
                out.push('\n');
            }
        }
        out.push('\n');
    }
    let hosts = &report["hosts"];
    let names = array(&hosts["named"])
        .iter()
        .map(|item| string(&item["host"]))
        .collect::<Vec<_>>();
    if !names.is_empty() {
        let _ = writeln!(out, "Hosts: {}", names.join(", "));
    }
    let unread = array(&hosts["unread"]);
    if !unread.is_empty() {
        let mut counts: Vec<(&str, usize)> = vec![];
        let mut undeclared = false;
        for row in unread {
            let kind = string(&row["kind"]);
            if let Some((_, n)) = counts.iter_mut().find(|(key, _)| *key == kind) {
                *n += 1;
            } else {
                counts.push((kind, 1));
            }
            undeclared |= matches!(kind, "hooks" | "mcpServers" | "lspServers" | "monitors")
                && !array(&hosts["declared"]["servers"]).contains(&row["name"]);
        }
        let _ = writeln!(
            out,
            "Hosts not read for: {}",
            counts
                .iter()
                .map(|(kind, n)| format!("{kind} ({n})"))
                .collect::<Vec<_>>()
                .join(", ")
        );
        if undeclared && hosts["declared"]["plugin"] == false {
            out.push_str("Hosts not declared: list what these parts reach under \"network.hosts\" in plugin.json\n");
        }
    }
    if !names.is_empty() || !unread.is_empty() {
        out.push('\n');
    }
    let dir = &report["directory"];
    if !dir.is_null() {
        let root = if manifest.is_null() {
            PathBuf::from(target)
        } else {
            manifest_root(Path::new(target))
        };
        directory_text(&mut out, &root, dir);
    }
    if !array(&report["advice"]).is_empty() {
        out.push_str("ℹ Advice (does not change the verdict):\n\n");
        for row in array(&report["advice"]) {
            let _ = writeln!(
                out,
                "  ❯ {}: {}\n      {}\n",
                string(&row["file"]),
                string(&row["message"]),
                string(&row["installLine"])
            );
        }
    }
    if errors {
        out.push_str("✘ Validation failed\n");
    } else if warnings && report["strict"] == true {
        out.push_str("✘ Validation failed (--strict treats warnings as errors)\n");
    } else if let Some(reason) = dir["failure"].as_str() {
        let _ = writeln!(out, "✘ Validation failed ({reason})");
    } else if warnings {
        out.push_str("✔ Validation passed with warnings\n");
    } else {
        out.push_str("✔ Validation passed\n");
    }
    out
}

fn directory_text(out: &mut String, root: &Path, dir: &Value) {
    let findings = array(&dir["findings"]);
    let notes = array(&dir["notes"]);
    if findings.is_empty() && dir["incomplete"] == true {
        for note in notes {
            let _ = writeln!(out, "{}\n", string(note));
        }
        return;
    }
    let _ = writeln!(out, "Plugin directory checks for {}. The plugin directory is the catalog that plugins are submitted to; this is a subset of what it runs.\n",root.display());
    if findings.is_empty() {
        out.push_str("✔ These checks found nothing to report\n\n");
    }
    for blocking in [true, false] {
        let items = findings
            .iter()
            .filter(|row| row["blocking"] == blocking)
            .collect::<Vec<_>>();
        let n = items.len();
        if n == 0 {
            continue;
        }
        if blocking {
            let _ = writeln!(
                out,
                "✘ Found {n} problem{} the plugin directory refuses a submission for:\n",
                plural(n)
            );
        } else {
            let _ = writeln!(out, "⚠ Found {n} plugin directory warning{}:\n", plural(n));
        }
        for row in items {
            let field = string(&row["field"]);
            let space = if field.is_empty() { "" } else { " " };
            let _ = writeln!(
                out,
                "  ❯ {}{space}{field}: {} ({}). {}",
                string(&row["file"]),
                string(&row["title"]),
                string(&row["code"]),
                string(&row["message"])
            );
            if let Some(fix) = row["fix"].as_str() {
                let _ = writeln!(out, "    Fix: {fix}");
            }
        }
        out.push('\n');
    }
    if !notes.is_empty() {
        out.push_str("About these checks:\n\n");
        for note in notes {
            let _ = writeln!(out, "  ❯ {}", string(note));
        }
        out.push('\n');
    }
    if dir["profile"].is_null() && !findings.is_empty() {
        out.push_str("These plugin directory checks do not change the result below.");
        if findings.iter().any(|item| item["blocking"] == true) {
            out.push_str(" To fail on problems the directory refuses a submission for, run this command with --profile directory.");
        }
        out.push_str("\n\n");
    }
    out.push_str(
        "The directory also runs a safety scan and a policy review that this command does not.\n\n",
    );
}
