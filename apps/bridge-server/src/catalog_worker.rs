//! Private, bounded Desktop metadata worker. No provider/runtime initialization.

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use lingxi_core::host::{FileSystem, FileSystemCacheIdentity};
use serde::{Deserialize, Serialize};
use session::jsonl::SessionDiscoveryScope;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};

const MAX_REQUEST_BYTES: usize = 64 * 1024;
const MAX_OUTPUT_BYTES: usize = 8 * 1024 * 1024;
const MAX_FILESYSTEMS: usize = 16;
const EMPTY_MARKER_CACHE_BYTES: usize = 1024 * 1024;
const IDLE_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    version: u8,
    id: u64,
    cwd: PathBuf,
    session_id: Option<String>,
    scope: Option<String>,
    transcript_path: Option<PathBuf>,
    history_before: Option<super::history_page::Cursor>,
    history_limit: Option<usize>,
    history_image: Option<super::history_image::ImageRequest>,
    #[serde(default)]
    history_latest: bool,
    activity_after: Option<u64>,
    activity_preview: Option<u64>,
    #[serde(default)]
    prepare_open: bool,
    #[serde(default, deserialize_with = "workspace_environment_flag")]
    workspace_environment: Option<bool>,
}

fn workspace_environment_flag<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<bool>, D::Error> {
    bool::deserialize(deserializer).map(Some)
}

#[derive(Serialize)]
struct ResponseHeader {
    version: u8,
    id: u64,
    bytes: usize,
    kind: &'static str,
}

fn encode_activity_preview(
    messages: Vec<session::jsonl::activity::PreviewMessage>,
    string_blocks: bool,
) -> Result<String, String> {
    #[derive(Serialize)]
    #[serde(untagged)]
    enum Block {
        Text(String),
        Units(Vec<u16>),
    }
    #[derive(Serialize)]
    struct Row {
        uuid: String,
        at: i64,
        blocks: Vec<Block>,
    }
    let rows = messages
        .into_iter()
        .map(|message| Row {
            uuid: message.uuid,
            at: message.at,
            blocks: message
                .blocks
                .into_iter()
                .map(|units| {
                    if string_blocks {
                        if let Ok(text) = String::from_utf16(&units) {
                            return Block::Text(text);
                        }
                    }
                    // Never substitute U+FFFD for a lone surrogate.
                    Block::Units(units)
                })
                .collect(),
        })
        .collect::<Vec<_>>();
    serde_json::to_string(&rows).map_err(|error| error.to_string())
}

struct Adapter {
    cwd: PathBuf,
    home: PathBuf,
    fs: Arc<dyn FileSystem>,
}

struct CatalogWorker {
    home: PathBuf,
    adapters: VecDeque<Adapter>,
    empty_markers: EmptyMarkerCache,
}

#[derive(PartialEq, Eq)]
struct Revision {
    len: u64,
    modified: SystemTime,
    created: Option<SystemTime>,
}

impl Revision {
    async fn read(path: &std::path::Path) -> Option<Self> {
        let metadata = tokio::fs::metadata(path).await.ok()?;
        Some(Self {
            len: metadata.len(),
            modified: metadata.modified().ok()?,
            created: metadata.created().ok(),
        })
    }
}

struct EmptyMarkerEntry {
    identity: FileSystemCacheIdentity,
    path: PathBuf,
    revision: Revision,
    empty: bool,
    bytes: usize,
}

/// Only a derived anchor bit is retained; exact-source captures remain uncached.
#[derive(Default)]
pub(super) struct EmptyMarkerCache {
    entries: VecDeque<EmptyMarkerEntry>,
    bytes: usize,
}

impl EmptyMarkerCache {
    pub(super) async fn is_empty(
        &mut self,
        row: &session::jsonl::SessionMetadata,
        fs: Arc<dyn FileSystem>,
    ) -> bool {
        let identity = fs.cache_identity();
        let revision = Revision::read(&row.path).await;
        if let (Some(identity), Some(revision)) = (&identity, &revision) {
            if let Some(index) = self.entries.iter().position(|entry| {
                entry.identity == *identity && entry.path == row.path && entry.revision == *revision
            }) {
                let entry = self.entries.remove(index).expect("a located marker exists");
                self.bytes -= entry.bytes;
                // OS timestamps do not report ACL/permission revocation.
                // Require a successful current backend read and stable source
                // revision before reusing the derived anchor bit.
                let readable = if let Some(path) = row.path.to_str() {
                    fs.read_file_prefix(path, 1).await.is_ok()
                } else {
                    false
                };
                if readable && Revision::read(&row.path).await.as_ref() == Some(revision) {
                    let empty = entry.empty;
                    self.bytes += entry.bytes;
                    self.entries.push_back(entry);
                    return empty;
                }
                // Preserve the original full-reader result on a denied or
                // unstable source instead of treating cache metadata as access.
            }
        }
        let Ok(loaded) = session::jsonl::JsonlReader::new(row.path.clone(), fs)
            .read_routed()
            .await
        else {
            return false;
        };
        let empty = loaded.messages_in_order.is_empty()
            && loaded.mobile_empty_sessions.contains(&row.uuid.to_string());
        if let (Some(identity), Some(revision)) = (identity, revision) {
            // Never publish a bit captured across a concurrently changed source.
            if Revision::read(&row.path).await.as_ref() != Some(&revision) {
                return empty;
            }
            if let Some(index) = self
                .entries
                .iter()
                .position(|entry| entry.identity == identity && entry.path == row.path)
            {
                self.bytes -= self
                    .entries
                    .remove(index)
                    .expect("a located marker exists")
                    .bytes;
            }
            let bytes = std::mem::size_of::<EmptyMarkerEntry>()
                + row.path.as_os_str().as_encoded_bytes().len()
                + format!("{identity:?}").len();
            if bytes > EMPTY_MARKER_CACHE_BYTES {
                return empty;
            }
            while self.bytes.saturating_add(bytes) > EMPTY_MARKER_CACHE_BYTES {
                let Some(entry) = self.entries.pop_front() else {
                    break;
                };
                self.bytes -= entry.bytes;
            }
            self.bytes += bytes;
            self.entries.push_back(EmptyMarkerEntry {
                identity,
                path: row.path.clone(),
                revision,
                empty,
                bytes,
            });
        }
        empty
    }
}

impl CatalogWorker {
    fn new(home: PathBuf) -> Self {
        Self {
            home,
            adapters: VecDeque::new(),
            empty_markers: EmptyMarkerCache::default(),
        }
    }

    fn filesystem(&mut self, cwd: PathBuf, home: PathBuf) -> Arc<dyn FileSystem> {
        let adapter = self
            .adapters
            .iter()
            .position(|entry| entry.cwd == cwd && entry.home == home)
            .and_then(|index| self.adapters.remove(index))
            .unwrap_or_else(|| Adapter {
                fs: Arc::new(crate::HostFileSystem::new(cwd.clone())),
                cwd,
                home,
            });
        let fs = Arc::clone(&adapter.fs);
        self.adapters.push_back(adapter);
        if self.adapters.len() > MAX_FILESYSTEMS {
            self.adapters.pop_front();
        }
        fs
    }

    async fn list(&mut self, request: &Request) -> Result<String, String> {
        if request.version != 2
            || request.id == 0
            || request.id > 9_007_199_254_740_991
            || !request.cwd.is_absolute()
        {
            return Err("invalid session catalog worker request".into());
        }
        if request
            .history_limit
            .is_some_and(|limit| !(1..=200).contains(&limit))
            || (request.history_limit.is_some() && request.history_before.is_none())
            || request.activity_preview.is_some_and(|cursor| cursor == 0)
            || (request.activity_preview.is_some()
                && (request.activity_after.is_some()
                    || request.history_before.is_some()
                    || request.history_latest
                    || request.history_image.is_some()
                    || request.scope.is_some()
                    || request.prepare_open
                    || request.workspace_environment.is_some()))
        {
            return Err("Invalid catalog read operation".into());
        }
        let cwd = tokio::fs::canonicalize(&request.cwd)
            .await
            .map_err(|_| "session catalog workspace is unavailable".to_string())?;
        if let Some(enabled) = request.workspace_environment {
            if !enabled
                || request.session_id.is_some()
                || request.scope.is_some()
                || request.transcript_path.is_some()
                || request.history_before.is_some()
                || request.history_image.is_some()
                || request.history_latest
                || request.activity_after.is_some()
                || request.prepare_open
            {
                return Err("invalid workspace environment request".into());
            }
            // The one-shot command resolves relative configuration paths against this cwd.
            let process_cwd = std::env::current_dir()
                .map_err(|_| "workspace environment working directory is unavailable")?;
            if tokio::fs::canonicalize(&process_cwd).await.ok() != Some(cwd) {
                return Err("workspace environment requires the worker's launch directory".into());
            }
            let output = super::workspace_environment_json(&process_cwd).await?;
            if output.len() > MAX_OUTPUT_BYTES {
                return Err("workspace environment output is too large".into());
            }
            return Ok(output);
        }
        let home = if self.home.is_absolute() {
            self.home.clone()
        } else {
            cwd.join(&self.home)
        };
        if request.prepare_open
            && (request.transcript_path.is_none()
                || request.session_id.is_none()
                || request.scope.is_none()
                || request.history_before.is_some()
                || request.history_image.is_some()
                || request.history_latest
                || request.activity_after.is_some())
        {
            return Err("an open preview requires an exact catalog selection".into());
        }
        if request.history_latest || request.history_image.is_some() {
            if request.scope.is_some()
                || request.history_before.is_some()
                || request.activity_after.is_some()
                || (request.history_latest && request.history_image.is_some())
            {
                return Err("Invalid history read operation".into());
            }
            let source = request
                .transcript_path
                .as_deref()
                .ok_or("History requires an exact source")?;
            let id = request
                .session_id
                .as_deref()
                .and_then(|id| uuid::Uuid::parse_str(id).ok())
                .ok_or("Invalid history session")?;
            let source = super::history_page::LatestSource::open(&home, source, id)?;
            let operation = request.history_image.clone();
            return tokio::task::spawn_blocking(move || {
                if let Some(operation) = operation {
                    let asset = super::history_image::read(source, operation)?;
                    return serde_json::to_string(&asset).map_err(|error| error.to_string());
                }
                let body = source.read(id)?.json;
                if body.len() > super::history_page::MAX_PREVIEW_BYTES {
                    return Err("History preview exceeds the output limit".into());
                }
                Ok(body)
            })
            .await
            .map_err(|error| error.to_string())?;
        }
        let (activity_after, activity_preview) = (request.activity_after, request.activity_preview);
        if activity_after.is_some() || activity_preview.is_some() {
            let id = request
                .session_id
                .as_deref()
                .and_then(|id| uuid::Uuid::parse_str(id).ok())
                .ok_or("Invalid activity session")?;
            let source = request
                .transcript_path
                .clone()
                .ok_or("Activity requires an exact source")?;
            super::validate_selected_transcript_identity(&source, &id.to_string())?;
            if source.parent().and_then(std::path::Path::parent)
                != Some(home.join("projects").as_path())
            {
                return Err("Activity source is outside the session catalog".into());
            }
            return tokio::task::spawn_blocking(move || {
                if let Some(cursor) = activity_preview {
                    let messages = session::jsonl::activity::preview(&source, cursor)
                        .map_err(|e| e.to_string())?;
                    // Older v2 clients only accept arrays. Older workers reject
                    // unknown request fields, so opt in at process launch.
                    let strings =
                        std::env::var(format!("{}CATALOG_STRING_PREVIEWS", branding::ENV_PREFIX))
                            .as_deref()
                            == Ok("1");
                    return encode_activity_preview(messages, strings);
                }
                let page =
                    session::jsonl::activity::page(&source, activity_after.unwrap_or_default())
                        .map_err(|e| e.to_string())?;
                serde_json::to_string(&page).map_err(|e| e.to_string())
            })
            .await
            .map_err(|e| e.to_string())?;
        }
        if let Some(cursor) = request.history_before.clone() {
            let source = request
                .transcript_path
                .clone()
                .ok_or("History requires an exact source")?;
            let session_id = request
                .session_id
                .as_deref()
                .and_then(|id| uuid::Uuid::parse_str(id).ok())
                .ok_or("Invalid history session")?;
            let limit = request.history_limit;
            let output = tokio::task::spawn_blocking(move || {
                super::history_page::read_limited(&source, session_id, cursor, limit)
                    .map(|page| page.json)
            })
            .await
            .map_err(|error| error.to_string())??;
            if output.len() > MAX_OUTPUT_BYTES {
                return Err("History page exceeds the output limit".into());
            }
            return Ok(output);
        }
        let scope = request
            .scope
            .as_deref()
            .map(|scope| match scope {
                "current" => Ok(SessionDiscoveryScope::Current),
                "repository" => Ok(SessionDiscoveryScope::Repository),
                "all" => Ok(SessionDiscoveryScope::All),
                _ => Err("invalid session catalog scope".to_string()),
            })
            .transpose()?;
        let output = if let Some(source) = request.transcript_path.as_deref() {
            let id = request
                .session_id
                .as_deref()
                .ok_or_else(|| "selected session id is required".to_string())?;
            let scope = scope.ok_or_else(|| "selected session scope is required".to_string())?;
            let uuid = super::validate_selected_transcript_identity(source, id)?;
            let preview_source = request
                .prepare_open
                .then(|| super::history_page::LatestSource::open(&home, source, uuid).ok())
                .flatten();
            // Exact-source requests still capture/revalidate the selected source;
            // they never resolve a cached UUID winner or a substitute transcript.
            let catalog =
                super::list_selected_session_json_from_in_scope(&cwd, &home, id, source, scope)
                    .await?;
            if !request.prepare_open {
                catalog
            } else {
                // A missing row must never expose a page from a different scope.
                let has_row = serde_json::from_str::<serde_json::Value>(&catalog)
                    .ok()
                    .and_then(|result| result["sessions"].as_array().map(|rows| !rows.is_empty()))
                    .unwrap_or(false);
                let preview = match preview_source.filter(|_| has_row) {
                    Some(source) => tokio::task::spawn_blocking(move || {
                        source
                            .read(uuid)
                            .ok()
                            .filter(|page| page.has_messages)
                            .map(|page| page.json)
                            .filter(|page| page.len() <= super::history_page::MAX_PREVIEW_BYTES)
                    })
                    .await
                    .ok()
                    .flatten(),
                    None => None,
                };
                // Both fragments are module-generated JSON. Preserve escaped
                // UTF-16 units in transcript text when framing them together.
                format!(
                    r#"{{"catalog":{catalog},"preview":{}}}"#,
                    preview.as_deref().unwrap_or("null")
                )
            }
        } else {
            let fs = self.filesystem(cwd.clone(), home.clone());
            // Discovery and revision/alias checks still run on every request.
            // Only unchanged derived row metadata survives between requests.
            super::list_sessions_json_using_fs(
                &cwd,
                &home,
                request.session_id.as_deref(),
                scope,
                fs,
                Some(&mut self.empty_markers),
            )
            .await?
        };
        if output.len() > MAX_OUTPUT_BYTES {
            return Err("session catalog output is too large".into());
        }
        Ok(output)
    }
}

async fn read_frame<R: AsyncBufRead + Unpin>(reader: &mut R) -> Result<Option<Vec<u8>>, String> {
    let mut frame = Vec::new();
    loop {
        let available = reader
            .fill_buf()
            .await
            .map_err(|_| "session catalog worker input failed".to_string())?;
        if available.is_empty() {
            return if frame.is_empty() {
                Ok(None)
            } else {
                Err("incomplete session catalog worker request".into())
            };
        }
        let newline = available.iter().position(|byte| *byte == b'\n');
        let take = newline.unwrap_or(available.len());
        if frame.len().saturating_add(take) > MAX_REQUEST_BYTES {
            return Err("session catalog worker request is too large".into());
        }
        frame.extend_from_slice(&available[..take]);
        reader.consume(take + usize::from(newline.is_some()));
        if newline.is_some() {
            return Ok(Some(frame));
        }
    }
}

pub(super) async fn run<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
    input: R,
    output: W,
) -> Result<(), String> {
    let home =
        super::brand_home().ok_or_else(|| "session catalog requires a config home".to_string())?;
    serve(input, output, home).await
}

async fn serve<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
    input: R,
    mut output: W,
    home: PathBuf,
) -> Result<(), String> {
    let mut input = BufReader::new(input);
    let mut worker = CatalogWorker::new(home);
    loop {
        let frame = match tokio::time::timeout(IDLE_TIMEOUT, read_frame(&mut input)).await {
            Ok(frame) => frame?,
            Err(_) => return Ok(()),
        };
        let Some(frame) = frame else { return Ok(()) };
        let request: Request = serde_json::from_slice(&frame)
            .map_err(|_| "invalid session catalog worker request".to_string())?;
        if request.version != 2 || request.id == 0 || request.id > 9_007_199_254_740_991 {
            return Err("invalid session catalog worker request".into());
        }
        let (kind, body) = match worker.list(&request).await {
            Ok(result) => ("output", result),
            Err(error) => (
                "error",
                serde_json::to_string(&error)
                    .map_err(|_| "failed to encode session catalog worker error".to_string())?,
            ),
        };
        let limit = if request.history_image.is_some() {
            super::history_image::MAX_IMAGE_OUTPUT
        } else {
            MAX_OUTPUT_BYTES
        };
        write_response(&mut output, request.id, kind, &body, limit).await?;
        output
            .flush()
            .await
            .map_err(|_| "session catalog worker output failed".to_string())?;
    }
}

/// Version 2: one small JSON header, exactly `bytes` raw JSON bytes, then LF.
/// Keep the original JSON representation, including escaped lone UTF-16
/// surrogates, without re-escaping the page or passing through serde Value.
async fn write_response<W: AsyncWrite + Unpin>(
    output: &mut W,
    id: u64,
    kind: &'static str,
    body: &str,
    limit: usize,
) -> Result<(), String> {
    if id == 0
        || id > 9_007_199_254_740_991
        || !matches!(kind, "output" | "error")
        || body.is_empty()
        || body.len() > limit
    {
        return Err("invalid session catalog worker response".into());
    }
    let header = serde_json::to_vec(&ResponseHeader {
        version: 2,
        id,
        bytes: body.len(),
        kind,
    })
    .map_err(|_| "failed to encode session catalog worker header".to_string())?;
    for fragment in [header.as_slice(), b"\n", body.as_bytes(), b"\n"] {
        output
            .write_all(fragment)
            .await
            .map_err(|_| "session catalog worker output failed".to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decode_responses(mut bytes: &[u8]) -> Vec<(serde_json::Value, &[u8])> {
        let mut result = Vec::new();
        while !bytes.is_empty() {
            let newline = bytes.iter().position(|byte| *byte == b'\n').unwrap();
            let header: serde_json::Value = serde_json::from_slice(&bytes[..newline]).unwrap();
            let length = header["bytes"].as_u64().unwrap() as usize;
            assert_eq!(header["version"], 2);
            let body = &bytes[newline + 1..newline + 1 + length];
            assert_eq!(bytes[newline + 1 + length], b'\n');
            bytes = &bytes[newline + 2 + length..];
            result.push((header, body));
        }
        result
    }

    #[tokio::test]
    async fn raw_response_keeps_json_bytes_unicode_surrogates_and_embedded_newlines() {
        let body = "{\n\"text\":\"中文🧪\\ud800\\udc00\\ud800\\\"\\\\\\n\"\n}";
        let mut output = Vec::new();
        write_response(&mut output, 1, "output", body, MAX_OUTPUT_BYTES)
            .await
            .unwrap();
        write_response(
            &mut output,
            2,
            "error",
            "\"scoped error\"",
            MAX_OUTPUT_BYTES,
        )
        .await
        .unwrap();
        let responses = decode_responses(&output);
        assert_eq!(responses.len(), 2);
        assert_eq!(responses[0].0["kind"], "output");
        assert_eq!(responses[0].1, body.as_bytes());
        assert_eq!(responses[1].0["kind"], "error");
        assert_eq!(responses[1].1, b"\"scoped error\"");
    }

    #[tokio::test]
    async fn response_bounds_and_request_ids_are_checked_before_output() {
        for (id, kind, body) in [
            (0, "output", "{}".to_owned()),
            (9_007_199_254_740_992, "output", "{}".to_owned()),
            (1, "other", "{}".to_owned()),
            (1, "output", String::new()),
            (1, "output", "x".repeat(MAX_OUTPUT_BYTES + 1)),
        ] {
            let mut output = Vec::new();
            assert!(
                write_response(&mut output, id, kind, &body, MAX_OUTPUT_BYTES)
                    .await
                    .is_err()
            );
            assert!(output.is_empty());
        }
        let root = tempfile::tempdir().unwrap();
        for (version, id) in [(1, 1), (2, 0), (2, 9_007_199_254_740_992_u64)] {
            let input = format!(
                "{}\n",
                serde_json::json!({"version":version,"id":id,"cwd":root.path()})
            );
            let mut output = Vec::new();
            assert!(serve(input.as_bytes(), &mut output, root.path().to_owned())
                .await
                .is_err());
            assert!(output.is_empty());
        }
    }

    #[test]
    fn activity_preview_preserves_lone_surrogates_and_legacy_clients() {
        let text = "Hello 世界😀";
        let units = text.encode_utf16().collect::<Vec<_>>();
        let encode = |compact| {
            let message = session::jsonl::activity::PreviewMessage {
                uuid: "example".into(),
                at: 123,
                blocks: vec![units.clone(), vec![65, 0xd800, 66]],
            };
            let body = encode_activity_preview(vec![message], compact).unwrap();
            serde_json::from_str::<serde_json::Value>(&body).unwrap()
        };
        assert_eq!(
            encode(true)[0]["blocks"],
            serde_json::json!([text, [65, 0xd800, 66]])
        );
        assert_eq!(
            encode(false)[0]["blocks"],
            serde_json::json!([units, [65, 0xd800, 66]])
        );
    }

    #[tokio::test]
    async fn committed_inbox_result_can_be_read_after_600_newer_rows() {
        use serde_json::json;
        use session::jsonl::durable_writer::DurableTranscriptWriter;
        use session::jsonl::{activity, JsonlMessage, JsonlWriter};

        let root = tempfile::tempdir().unwrap();
        let cwd = root.path().join("workspace");
        let home = root.path().join("config");
        std::fs::create_dir(&cwd).unwrap();
        let home = {
            std::fs::create_dir(&home).unwrap();
            home.canonicalize().unwrap()
        };
        let session_id = uuid::Uuid::new_v4();
        let transcript =
            session::jsonl::session_path(&home, cwd.to_str().unwrap(), &session_id.to_string());
        std::fs::create_dir_all(transcript.parent().unwrap()).unwrap();
        std::fs::write(&transcript, "").unwrap();
        let state = home.join("state");
        std::fs::create_dir(&state).unwrap();
        let fs = Arc::new(crate::HostFileSystem::new(home.clone()));
        let writer = JsonlWriter::new(transcript.clone(), fs)
            .with_durable_lock(Arc::new(DurableTranscriptWriter::open(state).unwrap()));
        writer
            .bootstrap_session_message_identity_snapshot(&transcript)
            .await
            .unwrap();
        let result_id = uuid::Uuid::new_v4();
        let result: JsonlMessage = serde_json::from_value(json!({
            "type": "assistant", "uuid": result_id, "sessionId": session_id,
            "timestamp": "2026-11-16T16:00:00Z",
            "message": { "id": "old", "role": "assistant", "stop_reason": "end_turn",
                "content": [{ "type": "text", "text": "Committed old result" }] }
        }))
        .unwrap();
        writer.append_batch(&[result]).await.unwrap();
        activity::finish_turn(&transcript, Some("old"), None, false).unwrap();
        let through = activity::summary(&transcript).unwrap().unwrap().cursor;
        assert!(through > 0);
        let newer = (0..600)
            .map(|index| {
                serde_json::from_value::<JsonlMessage>(json!({
                    "type": "user", "uuid": uuid::Uuid::new_v4(), "sessionId": session_id,
                    "message": { "role": "user", "content": format!("newer {index}") }
                }))
                .unwrap()
            })
            .collect::<Vec<_>>();
        writer.append_batch(&newer).await.unwrap();

        let input = format!(
            "{}\n",
            json!({
                "version": 2, "id": 1, "cwd": cwd, "sessionId": session_id,
                "transcriptPath": transcript, "activityPreview": through,
            })
        );
        let mut output = Vec::new();
        serve(input.as_bytes(), &mut output, home).await.unwrap();
        let responses = decode_responses(&output);
        assert_eq!(responses[0].0["kind"], "output");
        let body: serde_json::Value = serde_json::from_slice(responses[0].1).unwrap();
        assert_eq!(body[0]["uuid"], result_id.to_string());
        assert_eq!(
            body[0]["blocks"][0],
            json!("Committed old result".encode_utf16().collect::<Vec<_>>())
        );
    }

    #[test]
    fn filesystem_adapters_reuse_identity_and_have_a_bound() {
        let mut worker = CatalogWorker::new(PathBuf::from("/config"));
        let first = worker.filesystem(PathBuf::from("/first"), PathBuf::from("/config"));
        let again = worker.filesystem(PathBuf::from("/first"), PathBuf::from("/config"));
        assert!(Arc::ptr_eq(&first, &again));
        assert_eq!(first.cache_identity(), again.cache_identity());
        let other_home = worker.filesystem(PathBuf::from("/first"), PathBuf::from("/other"));
        assert!(!Arc::ptr_eq(&first, &other_home));
        for index in 0..MAX_FILESYSTEMS {
            worker.filesystem(
                PathBuf::from(format!("/workspace-{index}")),
                PathBuf::from("/config"),
            );
        }
        assert_eq!(worker.adapters.len(), MAX_FILESYSTEMS);
        let evicted = worker.filesystem(PathBuf::from("/first"), PathBuf::from("/config"));
        assert!(!Arc::ptr_eq(&first, &evicted));
    }

    #[tokio::test]
    async fn frames_are_bounded_before_allocating_an_unterminated_request() {
        let oversized = vec![b'x'; MAX_REQUEST_BYTES + 1];
        let mut input = BufReader::new(oversized.as_slice());
        assert!(read_frame(&mut input)
            .await
            .unwrap_err()
            .contains("too large"));
        let mut truncated = BufReader::new(b"{}".as_slice());
        assert!(read_frame(&mut truncated)
            .await
            .unwrap_err()
            .contains("incomplete"));
    }

    #[tokio::test]
    async fn protocol_keeps_errors_scoped_and_reuses_the_worker() {
        let root = tempfile::tempdir().unwrap();
        let cwd = root.path().canonicalize().unwrap();
        let requests = [
            serde_json::json!({"version":2,"id":1,"cwd":cwd,"scope":"invalid"}),
            serde_json::json!({"version":2,"id":2,"cwd":cwd,"scope":"current"}),
        ];
        let input = format!("{}\n{}\n", requests[0], requests[1]);
        let mut output = Vec::new();
        serve(input.as_bytes(), &mut output, cwd.join("empty-home"))
            .await
            .unwrap();
        let lines = decode_responses(&output);
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].0["id"], 1);
        assert_eq!(lines[0].0["kind"], "error");
        assert!(serde_json::from_slice::<String>(lines[0].1)
            .unwrap()
            .contains("scope"));
        assert_eq!(lines[1].0["id"], 2);
        let catalog: serde_json::Value = serde_json::from_slice(lines[1].1).unwrap();
        assert_eq!(catalog, serde_json::json!({"version":1,"sessions":[]}));
    }

    #[tokio::test]
    async fn workspace_environment_requires_a_dedicated_request_in_the_worker_directory() {
        use serde_json::json;

        let root = tempfile::tempdir().unwrap();
        let mut worker = CatalogWorker::new(root.path().join("home"));
        let mut query = json!({"version": 2, "id": 1, "cwd": std::env::current_dir().unwrap(), "workspaceEnvironment": true});
        for (field, value) in [
            ("sessionId", json!("11111111-2222-4333-8444-555555555555")),
            ("scope", json!("current")),
            ("transcriptPath", json!(root.path())),
            (
                "historyBefore",
                json!({"uuid": "11111111-2222-4333-8444-555555555555"}),
            ),
            ("activityAfter", json!(0)),
            ("workspaceEnvironment", json!(false)),
        ] {
            let mut invalid = query.clone();
            invalid[field] = value;
            let request = serde_json::from_value(invalid).unwrap();
            assert_eq!(
                worker.list(&request).await.unwrap_err(),
                "invalid workspace environment request"
            );
        }
        query["cwd"] = json!(root.path());
        let other_project = serde_json::from_value(query.clone()).unwrap();
        assert_eq!(
            worker.list(&other_project).await.unwrap_err(),
            "workspace environment requires the worker's launch directory"
        );
        for invalid in [json!(null), json!("true")] {
            query["workspaceEnvironment"] = invalid;
            assert!(serde_json::from_value::<Request>(query.clone()).is_err());
        }
    }

    #[tokio::test]
    async fn empty_anchor_projection_reuses_and_replaces_its_file_revision() {
        use std::io::Write;
        let root = tempfile::tempdir().unwrap();
        let cwd = root.path().canonicalize().unwrap();
        let home = cwd.join("home");
        let id = "11111111-2222-4333-8444-555555555555";
        let path = session::jsonl::session_path(&home, &cwd.to_string_lossy(), id);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let fixed = serde_json::json!({"type":"fixed-session-mode","sessionId":id,"sessionMode":"code","instructionEpoch":0});
        let anchor = serde_json::json!({"type":"custom-title","sessionId":id,"customTitle":"empty anchor","mobileEmptySession":1,"cwd":cwd});
        std::fs::write(&path, format!("{fixed}\n{anchor}\n")).unwrap();
        let request: Request = serde_json::from_value(
            serde_json::json!({"version":2,"id":1,"cwd":cwd,"scope":"current"}),
        )
        .unwrap();
        let mut worker = CatalogWorker::new(home.clone());
        for _ in 0..2 {
            let result: serde_json::Value =
                serde_json::from_str(&worker.list(&request).await.unwrap()).unwrap();
            assert_eq!(result["sessions"][0]["empty_session"], true);
            assert_eq!(worker.empty_markers.entries.len(), 1);
        }
        let initial_len = worker.empty_markers.entries[0].revision.len;
        let rename = serde_json::json!({"type":"custom-title","sessionId":id,"customTitle":"revised empty anchor","mobileEmptySession":1,"cwd":cwd});
        writeln!(
            std::fs::OpenOptions::new()
                .append(true)
                .open(&path)
                .unwrap(),
            "{rename}"
        )
        .unwrap();
        let result: serde_json::Value =
            serde_json::from_str(&worker.list(&request).await.unwrap()).unwrap();
        assert_eq!(result["sessions"][0]["title"], "revised empty anchor");
        assert_eq!(result["sessions"][0]["empty_session"], true);
        assert_eq!(worker.empty_markers.entries.len(), 1);
        assert!(worker.empty_markers.entries[0].revision.len > initial_len);
        assert!(worker.empty_markers.bytes <= EMPTY_MARKER_CACHE_BYTES);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let fs = worker.filesystem(cwd.clone(), home.clone());
            let row = session::jsonl::find_session_with_diagnostics(
                &home,
                &cwd.to_string_lossy(),
                uuid::Uuid::parse_str(id).unwrap(),
                fs.clone(),
            )
            .await
            .unwrap()
            .sessions
            .remove(0);
            let permissions = std::fs::metadata(&path).unwrap().permissions();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o000)).unwrap();
            // A privileged test runner may still read mode-000 files. Only
            // assert denial where the OS actually enforces that revocation.
            if fs
                .read_file_prefix(path.to_str().unwrap(), 1)
                .await
                .is_err()
            {
                assert!(!worker.empty_markers.is_empty(&row, fs).await);
                assert!(worker.empty_markers.entries.is_empty());
            }
            std::fs::set_permissions(&path, permissions).unwrap();
        }
    }
}
