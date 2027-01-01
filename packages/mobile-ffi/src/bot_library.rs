//! Native-only, owner-initiated access. A Bot never gets a file tool or a
//! caller-selected directory from this API. Use the runtime's logical CWD,
//! not the host path or the most recently open chat.
use super::invalid;
use harness_runtime::mobile::MobileEngineError;
use lingxi_core::host::rooted_fs::{self as fs, AtomicWriteOptions, FsError};
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};

type Result<T> = std::result::Result<T, MobileEngineError>;
const TEXT_LIMIT: usize = 128 * 1024;
static EDIT: Mutex<()> = Mutex::new(());

#[derive(uniffi::Record, Clone)]
pub struct BotLibraryScope {
    pub config_home: String,
    pub project_id: String,
    pub revision: i64,
    pub owner: String,
}

#[derive(uniffi::Enum, Clone, Copy, PartialEq, Eq)]
pub enum BotLibraryArea {
    Memory,
    ImportSkill,
    Delegation,
}

#[derive(uniffi::Record)]
pub struct BotLibraryEntry {
    pub name: String,
    pub size: i64,
    pub modified_ms: i64,
    pub detail: String,
}

pub(super) fn valid_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_digit() || (b'a'..=b'f').contains(&b)
            }
        })
}

pub(super) fn skill_name(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && !name.contains("..")
        && name
            .bytes()
            .enumerate()
            .all(|(i, b)| b.is_ascii_alphanumeric() || i > 0 && matches!(b, b'-' | b'_' | b'.'))
}

impl BotLibraryArea {
    fn limit(self) -> usize {
        if self == Self::Delegation {
            1024 * 1024
        } else {
            TEXT_LIMIT
        }
    }

    fn relative(self, name: &str) -> Result<PathBuf> {
        match self {
            Self::ImportSkill if skill_name(name) => Ok(Path::new(name).join("SKILL.md")),
            Self::Delegation if valid_id(name) => Ok(format!("{name}.json").into()),
            Self::Memory
                if name.strip_suffix(".md").is_some_and(|stem| {
                    !stem.is_empty()
                        && !name.contains("..")
                        && stem.chars().count() <= 121
                        && stem.chars().enumerate().all(|(i, c)| {
                            c.is_alphanumeric() || i > 0 && matches!(c, '_' | ' ' | '.' | '-')
                        })
                }) =>
            {
                Ok(name.into())
            }
            _ => Err(invalid()),
        }
    }
}

impl BotLibraryScope {
    pub(super) fn folder(&self, area: BotLibraryArea) -> Result<PathBuf> {
        let home = Path::new(&self.config_home);
        if !home.is_absolute() {
            return Err(invalid());
        }
        if area == BotLibraryArea::ImportSkill {
            return Ok("skills".into());
        }
        let id = &self.project_id;
        if !valid_id(id) || self.revision <= 0 {
            return Err(invalid());
        }
        let data = fs::read_to_string_limited(
            &branding::workspace_home(home).join("projects"),
            &Path::new(id).join("project.json"),
            2 * 1024 * 1024,
        )
        .map_err(|_| invalid())?;
        let project: serde_json::Value = serde_json::from_str(&data).map_err(|_| invalid())?;
        let guest = branding::LINGXI_RUNTIME_PROFILE
            .projects_guest_path()
            .join(id)
            .join("workspace");
        if project["id"] != *id
            || project["storageKind"] != "internal"
            || project["directory"].as_str() != guest.to_str()
            || project["activeDirectory"] != project["directory"]
            || !project["additionalDirectories"]
                .as_array()
                .is_some_and(Vec::is_empty)
            || !project["authoringIntentId"].is_null()
            || project["personalBot"]["revision"].as_i64() != Some(self.revision)
        {
            return Err(invalid());
        }
        let memory = memory::memdir::paths::user_memdir_for_project(home, &guest);
        let relative = memory.strip_prefix(home).map_err(|_| invalid())?;
        Ok(if area == BotLibraryArea::Memory {
            relative.to_owned()
        } else {
            let account = format!("{:x}", Sha256::digest(self.owner.as_bytes()));
            relative.with_file_name("bot-delegations").join(account)
        })
    }
}

fn opened(home: &Path, relative: &Path, limit: usize) -> Result<std::fs::File> {
    let file = fs::open_read_file_pinned(home, relative, None).map_err(|_| invalid())?;
    fs::validate_open_file_single_link(&file).map_err(|_| invalid())?;
    let meta = file.metadata().map_err(|_| invalid())?;
    if !meta.is_file() || meta.len() > limit as u64 {
        return Err(invalid());
    }
    Ok(file)
}

fn content(home: &Path, relative: &Path, limit: usize) -> Result<String> {
    let mut data = String::new();
    opened(home, relative, limit)?
        .take(limit as u64 + 1)
        .read_to_string(&mut data)
        .map_err(|_| invalid())?;
    if data.len() > limit || data.contains('\0') {
        return Err(invalid());
    }
    Ok(data)
}

#[uniffi::export]
pub fn personal_bot_entries(
    scope: BotLibraryScope,
    area: BotLibraryArea,
) -> Result<Vec<BotLibraryEntry>> {
    let home = Path::new(&scope.config_home);
    let folder = scope.folder(area)?;
    let mut path = home.to_owned();
    for part in &folder {
        path.push(part);
        match path.symlink_metadata() {
            Ok(m) if m.is_dir() => (),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
            _ => return Err(invalid()),
        }
    }
    let mut entries = Vec::new();
    for item in path.read_dir().map_err(|_| invalid())? {
        let item = item.map_err(|_| invalid())?;
        let Ok(mut name) = item.file_name().into_string() else {
            continue;
        };
        if area == BotLibraryArea::Delegation {
            let Some(id) = name.strip_suffix(".json") else {
                continue;
            };
            name = id.to_owned();
        }
        let Ok(leaf) = area.relative(&name) else {
            continue;
        };
        let Ok(mut file) = opened(home, &folder.join(leaf), area.limit()) else {
            continue;
        };
        let Ok(meta) = file.metadata() else { continue };
        let modified_ms = meta
            .modified()
            .ok()
            .and_then(|d| d.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_millis() as i64);
        let mut head = [0; 8192];
        let detail = if area == BotLibraryArea::Delegation {
            String::new()
        } else {
            let size = file.read(&mut head).unwrap_or_default();
            String::from_utf8_lossy(&head[..size])
                .lines()
                .take(32)
                .find_map(|line| line.strip_prefix("description:"))
                .unwrap_or_default()
                .trim()
                .trim_matches(['"', '\''])
                .chars()
                .filter(|c| !c.is_control())
                .take(300)
                .collect()
        };
        entries.push(BotLibraryEntry {
            name,
            size: meta.len() as i64,
            modified_ms,
            detail,
        });
        if entries.len() == 500 {
            break;
        }
    }
    if area == BotLibraryArea::Delegation {
        entries.sort_by_key(|item| std::cmp::Reverse(item.modified_ms));
    } else {
        entries.sort_by(|a, b| a.name.cmp(&b.name));
    }
    Ok(entries)
}

#[uniffi::export]
pub fn personal_bot_content(
    scope: BotLibraryScope,
    area: BotLibraryArea,
    name: String,
) -> Result<String> {
    let path = scope.folder(area)?.join(area.relative(&name)?);
    content(Path::new(&scope.config_home), &path, area.limit())
}

/// nil expected = create only. nil text = delete the exact reviewed version.
/// Serialize native editors, and revalidate again after staging because the
/// runtime can update its own memory while the editor is open.
#[uniffi::export]
pub fn edit_personal_bot_content(
    scope: BotLibraryScope,
    area: BotLibraryArea,
    name: String,
    expected: Option<String>,
    text: Option<String>,
) -> Result<()> {
    if area == BotLibraryArea::ImportSkill
        || expected.is_none() && text.is_none()
        || text
            .as_ref()
            .is_some_and(|v| v.len() > area.limit() || v.contains('\0'))
    {
        return Err(invalid());
    }
    let _lock = EDIT.lock().map_err(|_| invalid())?;
    let home = Path::new(&scope.config_home);
    let folder = scope.folder(area)?;
    let relative = folder.join(area.relative(&name)?);
    // A newly created Bot may have no transcripts (or config home) yet.
    // Anchor creation to its existing user home, never to the guest workspace.
    let root = if expected.is_none() {
        let parent = home.parent().ok_or_else(invalid)?;
        let identity = fs::root_identity(parent).map_err(|_| invalid())?;
        fs::ensure_directory_identity_pinned(
            parent,
            Path::new(home.file_name().ok_or_else(invalid)?),
            &identity,
        )
    } else {
        fs::root_identity(home)
    }
    .map_err(|_| invalid())?;
    let verify = || -> Result<()> {
        if scope.folder(area)? != folder {
            return Err(invalid());
        }
        if let Some(before) = &expected {
            if &content(home, &relative, area.limit())? != before {
                return Err(invalid());
            }
        }
        Ok(())
    };
    if let Some(text) = text {
        if expected.is_none() && personal_bot_entries(scope.clone(), area)?.len() >= 500 {
            return Err(invalid());
        }
        if expected.as_ref() == Some(&text) {
            return verify();
        }
        fs::atomic_write_stream_pinned_checked(
            home,
            &relative,
            AtomicWriteOptions {
                overwrite: expected.is_some(),
                create_parents: expected.is_none(),
                dir_mode: 0o700,
                file_mode: 0o600,
            },
            &root,
            |out| {
                out.write_all(text.as_bytes())
                    .map_err(|_| FsError::Io("Unable to save".into()))
            },
            || verify().map_err(|_| FsError::Io("Bot content changed".into())),
        )
        .map_err(|_| invalid())
    } else {
        verify()?;
        fs::remove_file_pinned(home, &relative, &root).map_err(|_| invalid())
    }
}
