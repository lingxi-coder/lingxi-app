use std::io::{self, BufRead, Read};
use std::path::Path;
use std::process::Stdio;

use anyhow::{bail, ensure, Context, Result};
use client::protocol::commands::ClientCommand;
use lingxi_core::host::rooted_fs::{lock_exclusive, PRIVATE_DIR_MODE, PRIVATE_FILE_MODE};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::sync::oneshot;

const MAX_REQUEST_BYTES: u64 = 64 * 1024;

/// This private, single-request helper owns both the settings subprocess and
/// its cancellation. The Desktop keeps stdin open and closes it when quitting.
pub async fn run(home: &Path) -> Result<()> {
    let (request, mut cancelled) = read_request()?;
    let source = download_source(&request)?;
    let mut worker = Command::new(std::env::current_exe()?)
        .arg("--project-settings-command")
        .stdin(Stdio::piped())
        .spawn()?;
    let pid = worker
        .id()
        .context("marketplace settings process has no PID")?;
    let sent = worker
        .stdin
        .take()
        .expect("marketplace settings input is piped")
        .write_all(&request)
        .await;

    let status = tokio::select! {
        biased;
        status = worker.wait() => status?,
        _ = &mut cancelled => {
            // The pinned marketplace writer clones into staging before taking
            // this lock, then holds it for cache publication, registry and
            // settings updates and rollback. Only cancel while we own it.
            let _commit_guard = if source.is_some() {
                let home = home.to_owned();
                match tokio::task::spawn_blocking(move || {
                    lock_exclusive(
                        &home,
                        Path::new("plugins/.marketplace.lock"),
                        PRIVATE_DIR_MODE,
                        PRIVATE_FILE_MODE,
                    )
                }).await? {
                    Ok(guard) => Some(guard),
                    Err(error) => {
                        worker.wait().await?;
                        return Err(error).context("could not fence marketplace writes before cancelling");
                    }
                }
            } else {
                None
            };
            if let Some(status) = worker.try_wait()? {
                status
            } else {
                worker.kill().await?;
                if let Some(source) = source {
                    remove_staged_clone(home, &source, pid)?;
                }
                bail!("default marketplace initialization cancelled");
            }
        },
    };
    sent.context("could not send the default marketplace request")?;
    ensure!(
        status.success(),
        "marketplace settings process failed ({status})"
    );
    Ok(())
}

fn read_request() -> Result<(Vec<u8>, oneshot::Receiver<()>)> {
    let (request_tx, request_rx) = std::sync::mpsc::sync_channel(1);
    let (cancel_tx, cancelled) = oneshot::channel();
    // Tokio's blocking stdin handle would keep the runtime alive on a
    // successful request until Desktop closed its end. This reader is only
    // used by the short-lived helper process.
    std::thread::spawn(move || -> io::Result<()> {
        let mut input = io::stdin().lock();
        let mut request = Vec::new();
        (&mut input)
            .take(MAX_REQUEST_BYTES + 1)
            .read_until(b'\n', &mut request)?;
        if request.last() == Some(&b'\n') && request.len() as u64 <= MAX_REQUEST_BYTES {
            let _ = request_tx.send(request);
            let _ = input.read(&mut [0u8; 1]);
        }
        let _ = cancel_tx.send(());
        Ok(())
    });
    Ok((
        request_rx
            .recv()
            .context("expected one bounded marketplace request")?,
        cancelled,
    ))
}

fn download_source(request: &[u8]) -> Result<Option<String>> {
    let ClientCommand::PluginAdmin { command } = serde_json::from_slice(request)? else {
        bail!("expected a plugin marketplace command");
    };
    if command.action == "get_catalog" {
        return Ok(None);
    }
    ensure!(
        command.action == "apply_operation" && command.scope.as_deref() == Some("user"),
        "expected a user marketplace registration"
    );
    let payload: serde_json::Value =
        serde_json::from_str(command.payload_json.as_deref().unwrap_or_default())?;
    ensure!(
        payload["action"] == "marketplace_add"
            && payload["scope"] == "user"
            && payload["confirmed"] == true,
        "expected a confirmed user marketplace registration"
    );
    let source = payload["source"].as_str().unwrap_or_default();
    let (owner, repo) = source
        .split_once('/')
        .context("expected a GitHub marketplace source")?;
    let is_segment = |segment: &str| {
        !segment.is_empty()
            && segment
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    };
    ensure!(
        is_segment(owner) && is_segment(repo),
        "expected a GitHub marketplace source"
    );
    Ok(Some(format!("{owner}-{repo}")))
}

fn remove_staged_clone(home: &Path, source: &str, pid: u32) -> io::Result<()> {
    let directory = home.join("plugins").join("marketplaces");
    match std::fs::symlink_metadata(&directory) {
        Ok(metadata) if metadata.is_dir() => {}
        Ok(_) => return Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    }
    // The native Git clone sanitizes the leading dot in `.incoming-`.
    let prefix = format!("-incoming-{source}-{pid}-");
    for entry in std::fs::read_dir(directory)? {
        let entry = entry?;
        if entry.file_type()?.is_dir()
            && entry
                .file_name()
                .to_str()
                .and_then(|name| name.strip_prefix(&prefix))
                .is_some_and(|nonce| {
                    !nonce.is_empty() && nonce.bytes().all(|byte| byte.is_ascii_digit())
                })
        {
            std::fs::remove_dir_all(entry.path())?;
        }
    }
    Ok(())
}
