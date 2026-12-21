//! A Bot copy is a standalone prompt, never a plugin installation. Only static
//! resource references can travel with it. Dynamic plugin context stays on Desktop.
use anyhow::{ensure, Context, Result};
use std::{
    collections::{BTreeMap, VecDeque},
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
};

const MAX_BYTES: u64 = 16 * 1024 * 1024;
const MAX_FILES: usize = 512;
const ROOT: &str = "${LINGXI_PLUGIN_ROOT}";
const SKILL: &str = "${LINGXI_SKILL_DIR}";

pub(super) fn regular_file(root: &Path, relative: &Path) -> Result<fs::Metadata> {
    let mut current = root.to_owned();
    for part in relative.components() {
        ensure!(
            matches!(part, Component::Normal(_)),
            "Expected a local plugin file"
        );
        current.push(part);
        ensure!(
            !current.symlink_metadata()?.is_symlink(),
            "Linked plugin file"
        );
    }
    let metadata = current.symlink_metadata()?;
    ensure!(
        metadata.is_file() && metadata.len() <= MAX_BYTES,
        "Invalid skill file"
    );
    Ok(metadata)
}

pub(super) struct Plan {
    entry: PathBuf,
    markdown: String,
    files: BTreeMap<PathBuf, PathBuf>,
    bytes: u64,
    pending: VecDeque<(PathBuf, bool)>,
}

impl Plan {
    fn add(&mut self, root: &Path, relative: &str, plugin_root: bool) -> Result<()> {
        let relative = Path::new(relative);
        // A reference to our own entry is already satisfied by the exported
        // SKILL.md. Do not relax component checks for any other skill.
        if !plugin_root && root.join(relative) == self.entry {
            return Ok(());
        }
        ensure!(
            relative.components().count() <= 8,
            "Resource nested too deeply"
        );
        for part in relative.components() {
            let name = part.as_os_str().to_string_lossy().to_ascii_lowercase();
            ensure!(
                !name.starts_with('.')
                    && !matches!(
                        name.as_str(),
                        "hooks"
                            | "commands"
                            | "agents"
                            | "skills"
                            | "plugin.json"
                            | "settings.json"
                            | "skill.md"
                    ),
                "Unsupported plugin component"
            );
        }
        let info = regular_file(root, relative)?;
        let target = if plugin_root {
            Path::new("plugin-assets").join(relative)
        } else {
            relative.to_owned()
        };
        let source = root.join(relative);
        if let Some(existing) = self.files.get(&target) {
            ensure!(*existing == source, "Conflicting skill resources");
            return Ok(());
        }
        self.bytes += info.len();
        ensure!(
            self.bytes <= MAX_BYTES && self.files.len() + 1 < MAX_FILES,
            "Skill is too large"
        );
        if relative.extension().is_some_and(|ext| {
            ext.eq_ignore_ascii_case("md") || ext.eq_ignore_ascii_case("markdown")
        }) {
            self.pending.push_back((relative.to_owned(), plugin_root));
        }
        self.files.insert(target, source);
        Ok(())
    }

    pub(super) fn write(self, directory: &Path) -> Result<()> {
        let mut total = self.markdown.len() as u64;
        for (relative, source) in self.files {
            let target = directory.join(relative);
            fs::create_dir_all(target.parent().unwrap())?;
            let metadata = source.symlink_metadata()?;
            total += metadata.len();
            ensure!(
                metadata.is_file() && total <= MAX_BYTES,
                "Skill resource changed"
            );
            let mut file = private_file(&target, Some(&metadata))?;
            let mut reader = fs::File::open(source)?.take(metadata.len() + 1);
            ensure!(
                std::io::copy(&mut reader, &mut file)? == metadata.len(),
                "Skill resource changed"
            );
        }
        private_file(&directory.join("SKILL.md"), None)?.write_all(self.markdown.as_bytes())?;
        Ok(())
    }
}

fn private_file(path: &Path, metadata: Option<&fs::Metadata>) -> Result<fs::File> {
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let executable = metadata.is_some_and(|m| m.permissions().mode() & 0o100 != 0);
        options.mode(if executable { 0o700 } else { 0o600 });
    }
    #[cfg(not(unix))]
    let _ = metadata;
    Ok(options.open(path)?)
}

fn file_token(text: &str) -> &str {
    text.split(|c: char| {
        c.is_whitespace()
            || matches!(
                c,
                '"' | '\'' | '<' | '>' | '(' | ')' | '[' | ']' | '\x60' | ',' | ';' | '#' | '?'
            )
    })
    .next()
    .unwrap_or_default()
    .trim_end_matches(['.', ':', '!', '。', '，'])
}

fn local_path(directory: &Path, value: &str) -> Result<PathBuf> {
    let mut path = directory.to_owned();
    for part in Path::new(value).components() {
        match part {
            Component::Normal(name) => path.push(name),
            Component::CurDir => {}
            Component::ParentDir if path.pop() => {}
            _ => anyhow::bail!("Resource outside the selected folder"),
        }
    }
    Ok(path)
}

fn resources_in(
    plan: &mut Plan,
    base: &Path,
    directory: &Path,
    plugin_root: bool,
    text: &str,
) -> Result<()> {
    // Local Markdown links are declared dependencies. Bare tokens may be
    // examples or instructions referring to a future project, so only copy
    // an actual adjacent file. Do not infer a dependency from a prefix.
    // Reference links and images declare their local destination on the
    // definition line. Route them through the same bounds checks as inline links.
    let definitions = text.lines().filter_map(|line| {
        let line = line.trim_start();
        let (label, destination) = line.strip_prefix('[')?.split_once("]:")?;
        (!label.is_empty() && !label.starts_with('^') && !label.contains(']'))
            .then_some(destination)
    });
    for tail in text.split("](").skip(1).chain(definitions) {
        let tail = tail.trim_start();
        let link = if let Some(quoted) = tail.strip_prefix('<') {
            let (destination, _) = quoted
                .split_once('>')
                .context("Unclosed Markdown link destination")?;
            destination.split(['?', '#']).next().unwrap_or_default()
        } else {
            file_token(tail)
        };
        if !link.is_empty() && !link.contains(':') && !link.starts_with(['/', '$']) {
            let relative = local_path(directory, link)?;
            plan.add(base, relative.to_str().unwrap(), plugin_root)?;
        }
    }
    for token in text.split(|c: char| c.is_whitespace() || matches!(c, '(' | '"' | '\'' | '`')) {
        let name = file_token(token);
        if name.is_empty()
            || name.starts_with(['/', '$'])
            || name.contains(':')
            || Path::new(name).extension().is_none()
        {
            continue;
        }
        let Ok(relative) = local_path(directory, name) else {
            continue;
        };
        if regular_file(base, &relative).is_ok() {
            plan.add(base, relative.to_str().unwrap(), plugin_root)?;
        }
    }
    Ok(())
}

pub(super) fn plan<'a>(
    root: &Path,
    entry: &Path,
    raw: &str,
    plugin: &str,
    siblings: impl Iterator<Item = &'a str>,
) -> Result<Plan> {
    let parent = entry
        .parent()
        .ok_or_else(|| anyhow::anyhow!("Invalid plugin prompt path"))?;
    let normalized = raw
        .replace("${CLAUDE_PLUGIN_ROOT}", ROOT)
        .replace("${CLAUDE_SKILL_DIR}", SKILL);
    for context in [
        "${CLAUDE_PLUGIN_DATA}",
        "${LINGXI_PLUGIN_DATA}",
        "${user_config.",
        "${userConfig.",
        "${CLAUDE_PROJECT_DIR}",
        "${LINGXI_PROJECT_DIR}",
    ] {
        ensure!(!normalized.contains(context), "Plugin context required");
    }
    let siblings: std::collections::HashSet<_> = siblings.collect();
    for token in normalized.split('$').skip(1) {
        let name = token
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '_')
            .next()
            .unwrap_or_default();
        ensure!(
            !siblings.contains(name) && !token.starts_with(&format!("{plugin}:")),
            "Another plugin skill is required"
        );
    }
    let markdown = normalized.replace(ROOT, &format!("{SKILL}/plugin-assets"));
    let mut plan = Plan {
        entry: entry.to_owned(),
        bytes: markdown.len() as u64,
        markdown,
        files: BTreeMap::new(),
        pending: VecDeque::new(),
    };
    ensure!(plan.bytes <= MAX_BYTES, "Skill is too large");
    for (token, base) in [(ROOT, root), (SKILL, parent)] {
        for tail in normalized.split(token).skip(1) {
            let Some(path) = tail.strip_prefix('/') else {
                ensure!(token == SKILL, "Dynamic plugin resource");
                continue;
            };
            plan.add(base, file_token(path), token == ROOT)?;
        }
    }
    resources_in(&mut plan, parent, Path::new(""), false, &normalized)?;
    // The files map deduplicates before queuing. Cyclic links cannot grow the
    // queue and every nested reference counts against the original limits.
    while let Some((path, plugin_root)) = plan.pending.pop_front() {
        let base = if plugin_root { root } else { parent };
        let content = fs::read_to_string(base.join(&path))?;
        resources_in(
            &mut plan,
            base,
            path.parent().unwrap(),
            plugin_root,
            &content,
        )?;
    }
    Ok(plan)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn self_reference_does_not_require_a_plugin() {
        let root = tempfile::tempdir().unwrap();
        let entry = root.path().join("SKILL.md");
        let body = "Read SKILL.md or see [this file](./SKILL.md).";
        fs::write(&entry, body).unwrap();
        let plan = plan(root.path(), &entry, body, "demo", std::iter::empty()).unwrap();
        assert!(plan.files.is_empty());
    }

    #[test]
    fn standalone_prompt_keeps_only_selected_static_dependencies() {
        let plugin = tempfile::tempdir().unwrap();
        let out = tempfile::tempdir().unwrap();
        let root = plugin.path();
        fs::create_dir(root.join("templates")).unwrap();
        fs::write(root.join("templates/example.md"), "Example").unwrap();
        fs::write(root.join("templates/other.md"), "Other").unwrap();
        fs::write(root.join("plugin.json"), "{}").unwrap();
        let raw = "Use ${CLAUDE_PLUGIN_ROOT}/templates/example.md or ${LINGXI_PLUGIN_ROOT}/templates/example.md.";
        let plan = plan(root, &root.join("SKILL.md"), raw, "demo", [].into_iter()).unwrap();
        assert_eq!(plan.files.len(), 1);
        plan.write(out.path()).unwrap();
        assert!(out
            .path()
            .join("plugin-assets/templates/example.md")
            .is_file());
        assert!(!out.path().join("plugin-assets/templates/other.md").exists());
        assert!(!out.path().join("plugin.json").exists());
        let copy = fs::read_to_string(out.path().join("SKILL.md")).unwrap();
        assert_eq!(copy.matches("${LINGXI_SKILL_DIR}").count(), 2);
    }

    #[test]
    fn follows_links_once_and_distinguishes_example_paths() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir(root.join("references")).unwrap();
        fs::write(root.join("references/guide.md"), "[outline](outline.md)").unwrap();
        fs::write(
            root.join("references/outline.md"),
            "[cycle](guide.md) [notes](../summary.txt)",
        )
        .unwrap();
        fs::write(root.join("summary.txt"), "notes").unwrap();
        let raw = "Read references/guide.md and summary.txt. Check project docs/roadmap.md";
        let p = plan(root, &root.join("SKILL.md"), raw, "demo", [].into_iter()).unwrap();
        assert_eq!(p.files.len(), 3);
        assert!(p.files.contains_key(Path::new("references/outline.md")));
        assert!(p.files.contains_key(Path::new("summary.txt")));
        fs::write(
            root.join("references/outline.md"),
            "[outside](../../unavailable.md)",
        )
        .unwrap();
        assert!(plan(root, &root.join("SKILL.md"), raw, "demo", [].into_iter()).is_err());
    }

    #[test]
    fn markdown_angle_destinations_keep_adjacent_files_and_validate_missing_links() {
        let plugin = tempfile::tempdir().unwrap();
        let root = plugin.path();
        fs::create_dir(root.join("references")).unwrap();
        fs::write(root.join("references/user guide.md"), "Help").unwrap();
        let file = root.join("SKILL.md");
        let md = "Read [guide](<references/user guide.md#section>)";
        assert_eq!(
            plan(root, &file, md, "demo", [].into_iter())
                .unwrap()
                .files
                .len(),
            1
        );
        for md in ["[x](<references/missing.md>)", "[x](<../outside.md>)"] {
            assert!(plan(root, &file, md, "demo", [].into_iter()).is_err());
        }
    }

    #[test]
    fn unresolvable_plugin_dependencies_do_not_become_standalone_skills() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir(root.join("hooks")).unwrap();
        fs::write(root.join("hooks/hooks.json"), "{}").unwrap();
        for source in [
            "${LINGXI_PLUGIN_ROOT}/hooks/hooks.json",
            "${CLAUDE_PLUGIN_DATA}/results",
            "Use $sibling or $ARGUMENTS",
            "Read [missing](assets/missing.md)",
            "Read ${user_config.example}",
            "See ${LINGXI_PLUGIN_ROOT}/missing.md",
        ] {
            assert!(
                plan(
                    root,
                    &root.join("SKILL.md"),
                    source,
                    "demo",
                    ["sibling"].into_iter()
                )
                .is_err(),
                "{source}"
            );
        }
    }
}
