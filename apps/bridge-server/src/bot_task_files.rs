//! Copy local Bot task files using the same anchored directory operations as
//! Market overlays. The host must never use a Bot's mutable pathname for I/O.
use crate::bot_market_files::platform::Directory;
use anyhow::{bail, ensure, Context, Result};
#[cfg(windows)]
use lingxi_core::host::rooted_fs::file_link_count;
use lingxi_core::host::rooted_fs::{opened_file_identity, RootIdentity};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::path::{Component, Path, PathBuf};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Input {
    parts: Vec<String>,
    name: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Copied {
    name: String,
    size: u64,
    sha256: String,
    identity: RootIdentity,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Batch {
    workspace: RootIdentity,
    inbox: RootIdentity,
    created_inbox: bool,
    files: Vec<Copied>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Retained {
    name: String,
    size: u64,
    sha256: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Limits {
    max_files: usize,
    max_file_bytes: u64,
    max_total_bytes: u64,
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Request {
    Copy {
        from: PathBuf,
        to: PathBuf,
        task: String,
        transfer: String,
        inputs: Vec<Input>,
        limits: Limits,
    },
    Finish {
        to: PathBuf,
        task: String,
        transfer: String,
        keep: Vec<Retained>,
    },
}

fn component(value: &str) -> bool {
    let mut pieces = Path::new(value).components();
    matches!(pieces.next(), Some(Component::Normal(part)) if part == value)
        && pieces.next().is_none()
        && !value.contains(['/', '\\', '\0'])
}

fn validate_destination(root: &Path, task: &str, transfer: &str) -> Result<()> {
    ensure!(
        root.is_absolute() && !root.components().any(|p| matches!(p, Component::ParentDir)),
        "Invalid Bot workspace"
    );
    ensure!(
        task.len() == 22
            && task
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'),
        "Invalid task id"
    );
    ensure!(
        transfer.len() == 32 && transfer.bytes().all(|byte| byte.is_ascii_hexdigit()),
        "Invalid transfer id"
    );
    Ok(())
}

fn staging_root(workspace: &Path, create: bool) -> Result<Directory> {
    Ok(
        Directory::open(workspace.parent().context("Invalid Bot workspace")?)?
            .child(".bot-task-transfers", create)?,
    )
}

fn remove_empty_inbox(parent: &Directory, task: &str, identity: RootIdentity) {
    if let Ok(directory) = parent.child(task, false) {
        if opened_file_identity(directory.handle()).ok() != Some(identity) {
            return;
        }
        drop(directory);
        let _ = parent.remove_dir(task);
    }
}

fn source(root: &Directory, input: &Input) -> Result<File> {
    let (leaf, parents) = input
        .parts
        .split_last()
        .context("The path is not a regular file")?;
    let mut directory = root.try_clone()?;
    for parent in parents {
        directory = directory.child(parent, false).map_err(source_error)?;
    }
    let file = directory.open_file(leaf).map_err(source_error)?;
    #[cfg(windows)]
    ensure!(
        file_link_count(&file)? == 1,
        "The source is not a regular file with a single name"
    );
    Ok(file)
}

fn source_error(error: io::Error) -> anyhow::Error {
    if error.kind() == io::ErrorKind::NotFound {
        anyhow::anyhow!("The source file does not exist")
    } else {
        anyhow::Error::new(error).context(
            "The source is not a regular file with a single name; symbolic links are not copied",
        )
    }
}

fn create_copy(
    directory: &Directory,
    existing: Option<&Directory>,
    name: &str,
) -> Result<(String, File)> {
    let (stem, extension) = name
        .rsplit_once('.')
        .filter(|(stem, _)| !stem.is_empty())
        .map_or((name, String::new()), |(stem, extension)| {
            (stem, format!(".{extension}"))
        });
    for number in 1..=1000 {
        let candidate = if number == 1 {
            name.to_owned()
        } else {
            format!("{stem} ({number}){extension}")
        };
        if existing
            .map(|inbox| inbox.exists(&candidate))
            .transpose()?
            .unwrap_or(false)
        {
            continue;
        }
        match directory.create_file(&candidate) {
            Ok(file) => return Ok((candidate, file)),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.into()),
        }
    }
    bail!("Too many files share this name")
}

fn remove_copy(directory: &Directory, name: &str, identity: RootIdentity) -> Result<()> {
    let file = match directory.open_file(name) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    if opened_file_identity(&file)? == identity {
        drop(file);
        directory.remove(name)?;
    }
    Ok(())
}

fn copy_one(
    directory: &Directory,
    existing: Option<&Directory>,
    mut source: File,
    name: &str,
    expected: u64,
) -> Result<Copied> {
    let (name, mut target) = create_copy(directory, existing, name)?;
    let identity = opened_file_identity(&target)?;
    let result = (|| -> Result<String> {
        let mut digest = Sha256::new();
        let mut count = 0;
        let mut chunk = [0; 65536];
        loop {
            let read = source.read(&mut chunk)?;
            if read == 0 {
                break;
            }
            count += read as u64;
            ensure!(
                count <= expected,
                "The file changed while it was being copied"
            );
            digest.update(&chunk[..read]);
            target.write_all(&chunk[..read])?;
        }
        ensure!(
            count == expected,
            "The file changed while it was being copied"
        );
        target.sync_all()?;
        Ok(format!("{:x}", digest.finalize()))
    })();
    drop(target);
    match result {
        Ok(sha256) => Ok(Copied {
            name,
            size: expected,
            sha256,
            identity,
        }),
        Err(error) => {
            let _ = remove_copy(directory, &name, identity);
            Err(error)
        }
    }
}

fn copy(
    from: &Path,
    to: &Path,
    task: &str,
    transfer: &str,
    inputs: Vec<Input>,
    limits: Limits,
) -> Result<Batch> {
    validate_destination(to, task, transfer)?;
    ensure!(
        from.is_absolute() && !from.components().any(|p| matches!(p, Component::ParentDir)),
        "Invalid Bot workspace"
    );
    ensure!(
        inputs.len() <= limits.max_files
            && limits.max_files <= 16
            && limits.max_file_bytes <= 32 * 1024 * 1024
            && limits.max_total_bytes <= 64 * 1024 * 1024,
        "Invalid task file limits"
    );
    ensure!(
        inputs.iter().all(|input| component(&input.name)
            && !input.parts.is_empty()
            && input.parts.iter().all(|part| component(part))),
        "Invalid task file path"
    );
    let root = Directory::open(from)?;
    let mut remaining = limits.max_total_bytes;
    let mut sources = Vec::with_capacity(inputs.len());
    for input in inputs {
        let file = source(&root, &input)?;
        let size = file.metadata()?.len();
        ensure!(
            size <= limits.max_file_bytes,
            "{} is larger than the {} MiB a task may carry",
            input.name,
            limits.max_file_bytes / (1024 * 1024)
        );
        ensure!(
            size <= remaining,
            "Files over {} MiB in all cannot be carried",
            limits.max_total_bytes / (1024 * 1024)
        );
        remaining -= size;
        sources.push((input.name, file, size));
    }
    let context = "The other workspace has something in the way of its inbox folder";
    let workspace = Directory::open(to).context(context)?;
    let parent = workspace.child("inbox", true).context(context)?;
    let existing = match parent.child(task, false) {
        Ok(directory) => Some(directory),
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => return Err(error).context(context),
    };
    let staging = staging_root(to, true)?;
    let transaction = format!("{task}.{transfer}");
    ensure!(
        !staging.exists(&transaction)?,
        "That task file transfer already exists"
    );
    let pending = staging.child(&transaction, true)?;
    let payload = pending.child("files", true)?;
    let mut batch = Batch {
        workspace: opened_file_identity(workspace.handle())?,
        inbox: opened_file_identity(existing.as_ref().unwrap_or(&payload).handle())?,
        created_inbox: existing.is_none(),
        files: Vec::new(),
    };
    for (name, source, size) in sources {
        batch
            .files
            .push(copy_one(&payload, existing.as_ref(), source, &name, size)?);
    }
    payload.sync()?;
    let mut manifest = BufWriter::new(pending.create_file("manifest.tmp")?);
    serde_json::to_writer(&mut manifest, &batch)?;
    manifest.flush()?;
    manifest.get_ref().sync_all()?;
    drop(manifest);
    pending.move_new("manifest.tmp", &pending, "manifest.json")?;
    pending.sync()?;
    if let Some(directory) = existing {
        for file in &batch.files {
            payload.move_new(&file.name, &directory, &file.name)?;
        }
        directory.sync()?;
        payload.sync()?;
    } else {
        drop(payload);
        pending.move_new("files", &parent, task)?;
        pending.sync()?;
        parent.sync()?;
    }
    Ok(batch)
}

/// Reconcile a transfer against the task facts already on disk. This also
/// handles a helper that published successfully but never returned its receipt.
fn finish(to: &Path, task: &str, transfer: &str, keep: &[Retained]) -> Result<()> {
    validate_destination(to, task, transfer)?;
    let staging = match staging_root(to, false) {
        Ok(value) => value,
        Err(error)
            if error
                .downcast_ref::<io::Error>()
                .is_some_and(|error| error.kind() == io::ErrorKind::NotFound) =>
        {
            return Ok(())
        }
        Err(error) => return Err(error),
    };
    let transaction = format!("{task}.{transfer}");
    let pending = match staging.child(&transaction, false) {
        Ok(value) => value,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    match pending.open_file("manifest.json") {
        Ok(manifest) => {
            let batch: Batch = serde_json::from_reader(BufReader::new(manifest.take(65_536)))?;
            if let Ok(workspace) = Directory::open(to) {
                if opened_file_identity(workspace.handle())? == batch.workspace {
                    if let Ok(parent) = workspace.child("inbox", false) {
                        if let Ok(directory) = parent.child(task, false) {
                            if opened_file_identity(directory.handle())? == batch.inbox {
                                for file in batch.files {
                                    ensure!(component(&file.name), "Invalid task file name");
                                    if !keep.iter().any(|keep| {
                                        keep.name == file.name
                                            && keep.size == file.size
                                            && keep.sha256 == file.sha256
                                    }) {
                                        remove_copy(&directory, &file.name, file.identity)?;
                                    }
                                }
                                directory.sync()?;
                                drop(directory);
                                if batch.created_inbox {
                                    remove_empty_inbox(&parent, task, batch.inbox);
                                }
                            }
                        }
                    }
                }
            }
            pending.remove("manifest.json")?;
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    if let Ok(payload) = pending.child("files", false) {
        for name in payload.names()? {
            payload.remove(&name)?;
        }
        drop(payload);
        pending.remove_dir("files")?;
    }
    if pending.exists("manifest.tmp")? {
        pending.remove("manifest.tmp")?;
    }
    pending.sync()?;
    drop(pending);
    staging.remove_dir(&transaction)?;
    staging.sync()?;
    Ok(())
}

pub fn run() -> Result<()> {
    let request = serde_json::from_reader(io::stdin().lock().take(1024 * 1024))?;
    match request {
        Request::Copy {
            from,
            to,
            task,
            transfer,
            inputs,
            limits,
        } => {
            let batch = copy(&from, &to, &task, &transfer, inputs, limits)?;
            serde_json::to_writer(io::stdout().lock(), &batch)?;
        }
        Request::Finish {
            to,
            task,
            transfer,
            keep,
        } => finish(&to, &task, &transfer, &keep)?,
    }
    Ok(())
}
