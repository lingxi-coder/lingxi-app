//! File transaction for the Market overlay of one Bot. All paths below the
//! canonical store root are opened relative to a protected parent directory.
use anyhow::{bail, ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use lingxi_core::host::rooted_fs::{opened_file_identity, RootIdentity};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    fs::File,
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
    time::UNIX_EPOCH,
};

#[cfg(unix)]
#[path = "bot_market_files/unix.rs"]
pub(crate) mod platform;
#[cfg(windows)]
#[path = "bot_market_files/windows.rs"]
pub(crate) mod platform;

const RECORD: &str = "bot.json";
const JOURNAL: &str = ".market-upgrade.json";
const PROGRESS: &str = ".market-upgrade-progress.json";
const MAX_TEXT: usize = 1024 * 1024;
const MAX_FILES: usize = 203;
// One host-owned provenance marker may accompany each replaced skill.
const MAX_EDITS: usize = MAX_FILES + 200;
// Match BotStore's independent 64 KiB record and 1 MiB skill budgets.
// Decode up to the largest possible field, then enforce the per-path limit.
const MAX_RECORD: usize = MAX_TEXT + 64 * 1024;
const MAX_ENCODED_TEXT: usize = MAX_RECORD.div_ceil(3) * 4;
fn text_limit(path: &str) -> usize {
    if path == RECORD {
        MAX_RECORD
    } else {
        MAX_TEXT
    }
}
const MAX_JOURNAL: usize = MAX_EDITS * (2 * MAX_ENCODED_TEXT + 1024);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    root: PathBuf,
    bot_id: String,
    #[serde(flatten)]
    action: Action,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
enum Action {
    Read { paths: Vec<String> },
    Apply { edits: Vec<Edit> },
    Recover,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Edit {
    path: String,
    #[serde(with = "edit_text")]
    before: Option<String>,
    #[serde(with = "edit_text")]
    after: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Journal {
    transaction: uuid::Uuid,
    edits: Vec<Edit>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Progress {
    transaction: uuid::Uuid,
    entries: Vec<Option<PreparedEdit>>,
    committed: bool,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct PreparedEdit {
    before: Option<FileVersion>,
    after: Option<FileVersion>,
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
struct FileVersion {
    identity: RootIdentity,
    modified: (bool, u64, u32),
}

impl FileVersion {
    fn of(file: &File) -> Result<Self> {
        let (after_epoch, elapsed) = match file.metadata()?.modified()?.duration_since(UNIX_EPOCH) {
            Ok(elapsed) => (true, elapsed),
            Err(earlier) => (false, earlier.duration()),
        };
        Ok(Self {
            identity: opened_file_identity(file)?,
            modified: (after_epoch, elapsed.as_secs(), elapsed.subsec_nanos()),
        })
    }
}

// Bound the transport and journal size even for text that needs JSON escaping.
mod edit_text {
    use super::*;
    pub fn serialize<S: serde::Serializer>(
        value: &Option<String>,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        value
            .as_ref()
            .map(|text| STANDARD.encode(text))
            .serialize(serializer)
    }
    pub fn deserialize<'de, D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Option<String>, D::Error> {
        Option::<String>::deserialize(deserializer)?
            .map(|text| {
                use serde::de::Error as _;
                if text.len() > MAX_ENCODED_TEXT {
                    return Err(D::Error::custom("BOT_UPGRADE_FILE_TOO_LARGE"));
                }
                String::from_utf8(STANDARD.decode(text).map_err(D::Error::custom)?)
                    .map_err(D::Error::custom)
            })
            .transpose()
    }
}

fn skill_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name != "."
        && name != ".."
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.'))
}

fn file_path(path: &str) -> bool {
    matches!(path, RECORD | "market-package.json")
        || path.strip_prefix("home/") == Some(branding::MEMORY_FILE)
        || matches!(path.split('/').collect::<Vec<_>>().as_slice(),
            ["home", "skills", name, "SKILL.md"] if skill_name(name))
}

fn checked_edits(edits: &[Edit]) -> Result<()> {
    let mut paths = HashSet::new();
    ensure!(
        edits.len() <= MAX_EDITS
            && edits.last().is_some_and(|edit| edit.path == RECORD
                && edit.before.is_some()
                && edit.after.is_some()
                && edit.before != edit.after),
        "INVALID_BOT_UPGRADE_JOURNAL"
    );
    for edit in edits {
        ensure!(
            (file_path(&edit.path)
                || (edit.after.is_none()
                    && edit.before.is_some()
                    && edit
                        .path
                        .strip_suffix("/.bot-skill-source.json")
                        .is_some_and(|dir| {
                            let entry = format!("{dir}/SKILL.md");
                            file_path(&entry) && edits.iter().any(|other| other.path == entry)
                        })))
                && paths.insert(edit.path.as_str())
                && edit
                    .before
                    .iter()
                    .chain(&edit.after)
                    .all(|text| text.len() <= text_limit(&edit.path)),
            "INVALID_BOT_UPGRADE_JOURNAL"
        );
    }
    Ok(())
}

fn parent(
    bot: &platform::Directory,
    path: &str,
    create: bool,
) -> Result<Option<(platform::Directory, String)>> {
    let (prefix, name) = path.rsplit_once('/').unwrap_or(("", path));
    let mut dir = bot.try_clone()?;
    for part in prefix.split('/').filter(|part| !part.is_empty()) {
        match dir.child(
            part,
            create && prefix.starts_with("home/skills/") && part != "home",
        ) {
            Ok(child) => dir = child,
            Err(error) if error.kind() == io::ErrorKind::NotFound && !create => return Ok(None),
            Err(error) => return Err(error).context("UNSAFE_BOT_UPGRADE_DIRECTORY"),
        }
    }
    Ok(Some((dir, name.into())))
}

fn read(bot: &platform::Directory, path: &str, cap: usize) -> Result<Option<String>> {
    let Some((dir, name)) = parent(bot, path, false)? else {
        return Ok(None);
    };
    Ok(snapshot(&dir, &name, cap)?.map(|(text, _)| text))
}

fn snapshot(
    dir: &platform::Directory,
    name: &str,
    cap: usize,
) -> Result<Option<(String, FileVersion)>> {
    let mut text = String::new();
    match dir.open_file(name) {
        Ok(file) => {
            let version = FileVersion::of(&file)?;
            file.take(cap as u64 + 1).read_to_string(&mut text)?;
            ensure!(text.len() <= cap, "BOT_UPGRADE_FILE_TOO_LARGE");
            Ok(Some((text, version)))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error).context("UNSAFE_BOT_UPGRADE_FILE"),
    }
}

fn replace(bot: &platform::Directory, path: &str, text: Option<&str>) -> Result<()> {
    let Some((dir, name)) = parent(bot, path, text.is_some())? else {
        return Ok(());
    };
    replace_leaf(&dir, &name, text)
}

fn replace_leaf(dir: &platform::Directory, name: &str, text: Option<&str>) -> Result<()> {
    if let Some(text) = text {
        let temporary = format!(".market-write-{}", uuid::Uuid::new_v4().simple());
        let mut file = dir.create_file(&temporary)?;
        let result = (|| -> io::Result<()> {
            file.write_all(text.as_bytes())?;
            file.sync_all()?;
            drop(file);
            dir.rename(&temporary, name)?;
            dir.sync()
        })();
        if result.is_err() {
            let _ = dir.remove(&temporary);
        }
        result?;
    } else {
        match dir.remove(name) {
            Ok(()) => dir.sync()?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

fn stage_name(transaction: uuid::Uuid, index: usize) -> String {
    format!(".market-stage-{}-{index}", transaction.simple())
}

fn backup_name(transaction: uuid::Uuid, index: usize) -> String {
    format!(".market-backup-{}-{index}", transaction.simple())
}

/// Vacate an existing name before publishing. Both moves refuse replacement,
/// and the vacated file remains available even if an editor saved concurrently.
fn exchange(bot: &platform::Directory, edit: &Edit, progress: &mut Progress) -> Result<()> {
    let index = progress.entries.len();
    if edit.before == edit.after {
        ensure!(
            read(bot, &edit.path, text_limit(&edit.path))? == edit.before,
            "BOT_UPGRADE_CHANGED"
        );
        progress.entries.push(None);
        return Ok(());
    }
    let (directory, name) =
        parent(bot, &edit.path, edit.after.is_some())?.context("BOT_UPGRADE_CHANGED")?;
    let current = snapshot(&directory, &name, text_limit(&edit.path))?;
    ensure!(
        current.as_ref().map(|(text, _)| text) == edit.before.as_ref(),
        "BOT_UPGRADE_CHANGED"
    );
    let stage = stage_name(progress.transaction, index);
    let after = if let Some(text) = &edit.after {
        let mut file = directory.create_file(&stage)?;
        file.write_all(text.as_bytes())?;
        file.sync_all()?;
        drop(file);
        directory.sync()?;
        Some(FileVersion::of(&directory.open_file(&stage)?)?)
    } else {
        None
    };
    progress.entries.push(Some(PreparedEdit {
        before: current.as_ref().map(|(_, version)| *version),
        after,
    }));
    replace(bot, PROGRESS, Some(&serde_json::to_string(&progress)?))?;
    if current.is_some() {
        let backup = backup_name(progress.transaction, index);
        directory
            .move_new(&name, &directory, &backup)
            .context("BOT_UPGRADE_CHANGED")?;
        directory.sync()?;
        ensure!(
            snapshot(&directory, &backup, text_limit(&edit.path))? == current,
            "BOT_UPGRADE_CHANGED"
        );
    }
    if edit.after.is_some() {
        directory
            .move_new(&stage, &directory, &name)
            .context("BOT_UPGRADE_CHANGED")?;
    }
    directory.sync()?;
    Ok(())
}

fn restore_or_preserve(
    dir: &platform::Directory,
    from: &str,
    name: &str,
    unchanged: bool,
) -> Result<()> {
    match dir.move_new(from, dir, name) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists && unchanged => {
            dir.remove(from)?
        }
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            let conflict = format!(".market-conflict-{}", uuid::Uuid::new_v4().simple());
            dir.move_new(from, dir, &conflict)?;
        }
        Err(error) => return Err(error.into()),
    }
    Ok(dir.sync()?)
}

#[cfg(all(test, any(unix, windows)))]
mod concurrency_tests {
    use super::*;

    #[test]
    fn rollback_preserves_both_independent_saves_when_the_target_is_occupied() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        std::fs::write(root.join("backup"), "first save").unwrap();
        std::fs::write(root.join("persona"), "second save").unwrap();
        let directory = platform::Directory::open(&root).unwrap();

        restore_or_preserve(&directory, "backup", "persona", false).unwrap();

        assert_eq!(
            std::fs::read_to_string(root.join("persona")).unwrap(),
            "second save"
        );
        let saved = directory
            .names()
            .unwrap()
            .into_iter()
            .find(|name| name.starts_with(".market-conflict-"))
            .unwrap();
        assert_eq!(
            std::fs::read_to_string(root.join(saved)).unwrap(),
            "first save"
        );
        assert!(!root.join("backup").exists());
    }

    #[test]
    fn publish_cannot_overwrite_a_name_saved_after_preparation() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        std::fs::write(root.join("stage"), "release").unwrap();
        let directory = platform::Directory::open(&root).unwrap();
        assert!(!directory.exists("persona").unwrap());
        std::fs::write(root.join("persona"), "editor save").unwrap();

        let error = directory
            .move_new("stage", &directory, "persona")
            .unwrap_err();

        assert_eq!(std::fs::read(root.join("stage")).unwrap(), b"release");
        assert_eq!(error.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(
            std::fs::read_to_string(root.join("persona")).unwrap(),
            "editor save"
        );
    }
}

/// The record's own staged identity is the commit marker. Before it, undo
/// only materialized exchanges, keeping any independent save or replacement.
fn recover(bot: &platform::Directory) -> Result<bool> {
    let Some(journal) = read(bot, JOURNAL, MAX_JOURNAL)? else {
        replace(bot, PROGRESS, None)?;
        return Ok(false);
    };
    let Journal { transaction, edits } = serde_json::from_str(&journal)?;
    drop(journal);
    checked_edits(&edits)?;
    let progress = read(bot, PROGRESS, 131_072)?
        .map(|value| serde_json::from_str::<Progress>(&value))
        .transpose()?;
    ensure!(
        progress
            .as_ref()
            .is_none_or(|step| step.transaction == transaction
                && step.entries.len() <= edits.len()),
        "INVALID_BOT_UPGRADE_JOURNAL"
    );
    let version = |index| {
        progress
            .as_ref()
            .and_then(|step| step.entries.get(index))
            .copied()
            .flatten()
    };
    let record = edits.last().context("INVALID_BOT_UPGRADE_JOURNAL")?;
    let committed = progress.as_ref().is_some_and(|step| step.committed)
        || snapshot(bot, RECORD, MAX_RECORD)?.is_some_and(|(text, file)| {
            version(edits.len() - 1).and_then(|edit| edit.after) == Some(file)
                && Some(&text) == record.after.as_ref()
        });
    for (index, edit) in edits.iter().enumerate().rev() {
        let Some((directory, name)) = parent(bot, &edit.path, false)? else {
            continue;
        };
        let stage = stage_name(transaction, index);
        let backup = backup_name(transaction, index);
        if let Some(prepared) = version(index) {
            if !committed {
                let displaced = format!(".market-undo-{}-{index}", transaction.simple());
                let current = snapshot(&directory, &name, text_limit(&edit.path))?;
                let installed = |text: &String, file: &FileVersion| {
                    prepared.after == Some(*file) && edit.after.as_ref() == Some(text)
                };
                if current
                    .as_ref()
                    .is_some_and(|(text, file)| installed(text, file))
                {
                    match directory.move_new(&name, &directory, &displaced) {
                        Ok(()) => directory.sync()?,
                        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                        Err(error) => return Err(error.into()),
                    };
                }
                if let Some((text, file)) =
                    snapshot(&directory, &displaced, text_limit(&edit.path))?
                {
                    if installed(&text, &file) {
                        directory.remove(&displaced)?;
                    } else {
                        restore_or_preserve(&directory, &displaced, &name, false)?;
                    }
                }
            }
            if let Some((text, file)) = snapshot(&directory, &backup, text_limit(&edit.path))? {
                let unchanged =
                    prepared.before == Some(file) && edit.before.as_ref() == Some(&text);
                if committed {
                    if unchanged {
                        directory.remove(&backup)?;
                    } else {
                        let conflict =
                            format!(".market-conflict-{}", uuid::Uuid::new_v4().simple());
                        directory.move_new(&backup, &directory, &conflict)?;
                    }
                } else {
                    restore_or_preserve(&directory, &backup, &name, unchanged)?;
                }
            }
        }
        replace_leaf(&directory, &stage, None)?;
        drop(directory);
        if committed
            && edit.after.is_none()
            && edit.before.is_some()
            && edit.path.starts_with("home/skills/")
            && edit.path.ends_with("/SKILL.md")
        {
            let skill = edit.path.trim_end_matches("/SKILL.md");
            if let Ok(Some((parent, name))) = parent(bot, skill, false) {
                if parent.remove_dir(&name).is_ok() {
                    let _ = parent.sync();
                }
            }
        }
    }
    replace(bot, JOURNAL, None)?;
    replace(bot, PROGRESS, None)?;
    Ok(committed)
}

fn apply(bot: &platform::Directory, mut edits: Vec<Edit>) -> Result<()> {
    ensure!(
        edits.len() <= MAX_FILES && edits.iter().all(|edit| file_path(&edit.path)),
        "INVALID_BOT_UPGRADE_JOURNAL"
    );
    // Capture marker removals under the same lock and journal as the content.
    // Never accept a marker path from the release or the IPC caller.
    let mut markers = Vec::new();
    for edit in &edits {
        if let Some(dir) = edit.path.strip_suffix("/SKILL.md") {
            let path = format!("{dir}/.bot-skill-source.json");
            if let Some(previous) = read(bot, &path, MAX_TEXT)? {
                markers.push(Edit {
                    path,
                    before: Some(previous),
                    after: None,
                });
            }
        }
    }
    edits.splice(0..0, markers);
    checked_edits(&edits)?;
    for edit in &edits {
        ensure!(
            read(bot, &edit.path, text_limit(&edit.path))? == edit.before,
            "BOT_UPGRADE_CHANGED"
        );
    }
    let transaction = uuid::Uuid::new_v4();
    let journal = Journal { transaction, edits };
    let wire = serde_json::to_string(&journal)?;
    ensure!(wire.len() <= MAX_JOURNAL, "BOT_UPGRADE_JOURNAL_TOO_LARGE");
    replace(bot, JOURNAL, Some(&wire))?;
    drop(wire);
    let result = (|| -> Result<()> {
        let mut progress = Progress {
            transaction,
            entries: Vec::new(),
            committed: false,
        };
        for edit in &journal.edits {
            exchange(bot, edit, &mut progress)?;
        }
        progress.committed = true;
        replace(bot, PROGRESS, Some(&serde_json::to_string(&progress)?))?;
        Ok(())
    })();
    // Recovery rereads the durable journal, including every old and new file.
    drop(journal);
    if recover(bot)? {
        Ok(())
    } else {
        result.and_then(|()| bail!("BOT_UPGRADE_CHANGED"))
    }
}

fn open_bot(root: &Path, bot_id: &str) -> Result<(platform::Directory, File)> {
    ensure!(
        bot_id.len() == 22
            && bot_id
                .bytes()
                .all(|v| v.is_ascii_alphanumeric() || v == b'-' || v == b'_'),
        "INVALID_BOT_ID"
    );
    ensure!(
        root.is_absolute()
            && !root
                .components()
                .any(|part| matches!(part, Component::ParentDir)),
        "UNSAFE_BOT_UPGRADE_DIRECTORY"
    );
    let bot = platform::Directory::open(root)?.child(bot_id, false)?;
    let lock = bot.lock()?;
    Ok((bot, lock))
}

pub fn run() -> Result<()> {
    let mut input = String::new();
    io::stdin()
        .take(MAX_JOURNAL as u64 + 1)
        .read_to_string(&mut input)?;
    ensure!(input.len() <= MAX_JOURNAL, "BOT_UPGRADE_JOURNAL_TOO_LARGE");
    let Request {
        root,
        bot_id,
        action,
    } = serde_json::from_str(&input)?;
    drop(input);
    let (bot, _lock) = open_bot(&root, &bot_id)?;
    recover(&bot)?;
    match action {
        Action::Read { paths } => {
            ensure!(
                paths.len() <= MAX_FILES && paths.iter().all(|path| file_path(path)),
                "INVALID_BOT_UPGRADE_FILE"
            );
            let values = paths
                .iter()
                .map(|path| {
                    read(&bot, path, text_limit(path))
                        .map(|text| text.map(|text| STANDARD.encode(text)))
                })
                .collect::<Result<Vec<_>>>()?;
            serde_json::to_writer(io::stdout().lock(), &values)?;
        }
        Action::Apply { edits } => apply(&bot, edits)?,
        Action::Recover => {}
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const BOT: &str = "Bot0000000000000000001";

    #[test]
    fn recovering_an_interrupted_market_upgrade_restores_only_its_own_changes() -> Result<()> {
        let fixture = tempfile::tempdir()?;
        let root = fixture.path().canonicalize()?;
        std::fs::create_dir_all(root.join(BOT).join("home/skills/notes"))?;
        std::fs::create_dir_all(root.join(BOT).join("home/skills/example"))?;
        let (bot, _lock) = open_bot(&root, BOT)?;
        let edits = vec![
            Edit {
                path: format!("home/{}", branding::MEMORY_FILE),
                before: Some("old role".into()),
                after: Some("new role".into()),
            },
            Edit {
                path: "home/skills/notes/SKILL.md".into(),
                before: Some("old notes".into()),
                after: Some("new notes".into()),
            },
            Edit {
                path: "home/skills/example/SKILL.md".into(),
                before: Some("old example".into()),
                after: Some("new example".into()),
            },
            Edit {
                path: "market-package.json".into(),
                before: Some("old manifest".into()),
                after: Some("new manifest".into()),
            },
            Edit {
                path: RECORD.into(),
                before: Some("old record".into()),
                after: Some("new record".into()),
            },
        ];
        for edit in &edits {
            replace(&bot, &edit.path, edit.before.as_deref())?;
        }
        let transaction = uuid::Uuid::new_v4();
        let journal = Journal { transaction, edits };
        let mut progress = Progress {
            transaction,
            entries: Vec::new(),
            committed: false,
        };
        replace(&bot, JOURNAL, Some(&serde_json::to_string(&journal)?))?;
        exchange(&bot, &journal.edits[0], &mut progress)?;
        exchange(&bot, &journal.edits[1], &mut progress)?;
        exchange(&bot, &journal.edits[2], &mut progress)?;
        replace(&bot, "home/skills/notes/SKILL.md", Some("new notes"))?;
        let mut inplace = std::fs::OpenOptions::new()
            .write(true)
            .truncate(true)
            .open(root.join(BOT).join("home/skills/example/SKILL.md"))?;
        inplace.write_all(b"new example")?;
        inplace.set_modified(UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000))?;
        drop(inplace);
        replace(&bot, "market-package.json", Some("new manifest"))?;
        assert!(!recover(&bot)?);
        assert_eq!(
            read(&bot, &format!("home/{}", branding::MEMORY_FILE), MAX_TEXT)?.as_deref(),
            Some("old role")
        );
        assert_eq!(
            read(&bot, "home/skills/notes/SKILL.md", MAX_TEXT)?.as_deref(),
            Some("new notes")
        );
        assert_eq!(
            read(&bot, "home/skills/example/SKILL.md", MAX_TEXT)?.as_deref(),
            Some("new example")
        );
        assert_eq!(
            read(&bot, "market-package.json", MAX_TEXT)?.as_deref(),
            Some("new manifest")
        );
        assert_eq!(read(&bot, RECORD, MAX_TEXT)?.as_deref(), Some("old record"));
        assert!(read(&bot, JOURNAL, MAX_JOURNAL)?.is_none());
        Ok(())
    }
}
