//! Private Desktop control. File contents and path authority stay with the
//! runtime. The renderer can name only a complete, previously recorded turn.
use super::{
    deserialize_source, serialize_source, BridgeConnection, ClientEvent, FrameSink, Ordering,
    Utf16JsonProjection,
};
use harness_runtime::desktop::DesktopRuntime;
use lingxi_core::host::OrchestratorHandle;
use session::file_history::turn::{
    Action, Outcome, TurnSnapshots, MAX_IDS_BYTES, MAX_ID_BYTES, MAX_TOOL_IDS,
};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use uuid::Uuid;

pub(super) struct Owner {
    runtime: Weak<DesktopRuntime>,
    session_id: Uuid,
    root: std::path::PathBuf,
    // Writes and receipt reads share the socket's ordered command lane. Only
    // the latest receipt is needed. A missing receipt never authorizes retry.
    last: Mutex<Option<(Request, Utf16JsonProjection)>>,
}
pub(super) type Binding = Arc<OnceLock<Owner>>;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    session_id: Uuid,
    snapshot: Uuid,
    ids: Vec<String>,
    action: Action,
    operation_id: Option<Uuid>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Key {
    snapshot: Uuid,
    ids: Vec<String>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Batch {
    session_id: Uuid,
    entries: Vec<Key>,
}

// Bound the borrowed values before making any owned copies in deserialize_source.
#[derive(Default)]
struct IdBudget {
    count: usize,
    bytes: usize,
}

impl IdBudget {
    fn check(&mut self, params: &Utf16JsonProjection, path: &str) -> Result<(), String> {
        let ids = params.at_pointer(path).ok_or("missing tool IDs")?;
        let count = ids.array_len().ok_or("expected tool ID array")?;
        if count == 0 || count > MAX_TOOL_IDS - self.count {
            return Err("invalid tool ID count".into());
        }
        self.count += count;
        for index in 0..count {
            let id = ids
                .get_index(index)
                .and_then(|item| item.as_str())
                .ok_or("invalid tool ID")?;
            if id.is_empty() || id.len() > MAX_ID_BYTES || id.len() > MAX_IDS_BYTES - self.bytes {
                return Err("invalid tool ID size".into());
            }
            self.bytes += id.len();
        }
        Ok(())
    }
}

fn read_batch(params: &Utf16JsonProjection, count: usize) -> Result<Batch, String> {
    if !(1..=16).contains(&count) {
        return Err("invalid snapshot batch size".into());
    }
    let mut budget = IdBudget::default();
    for index in 0..count {
        budget.check(params, &format!("/entries/{index}/ids"))?;
    }
    deserialize_source(params)
}

pub(super) fn observe(binding: &Binding, event: &ClientEvent) {
    if !matches!(
        event,
        ClientEvent::TurnStarted { .. } | ClientEvent::TurnEnded { .. }
    ) {
        return;
    }
    let Some(owner) = binding.get() else { return };
    let Some(runtime) = owner.runtime.upgrade() else {
        return;
    };
    observe_turn(&runtime.file_history.turn_snapshots, &owner.root, event);
}

fn observe_turn(snapshots: &TurnSnapshots, root: &std::path::Path, event: &ClientEvent) {
    match event {
        ClientEvent::TurnStarted { .. } => snapshots.begin(root),
        ClientEvent::TurnEnded { .. } => snapshots.finish(),
        _ => {}
    }
}

pub(super) fn decorate(binding: &Binding, event: &mut ClientEvent, view: &serde_json::Value) {
    if let Some(runtime) = binding.get().and_then(|owner| owner.runtime.upgrade()) {
        decorate_result(&runtime.file_history.turn_snapshots, event, view);
    }
}

fn decorate_result(snapshots: &TurnSnapshots, event: &mut ClientEvent, view: &serde_json::Value) {
    let ClientEvent::ToolUseResult {
        id,
        result_json,
        is_error: false,
        display,
        tool,
    } = event
    else {
        return;
    };
    let Some(token) = snapshots.token_for(id) else {
        return;
    };
    // The adapter has already parsed this display view. Never round-trip the
    // original JSON through serde: it can contain unpaired UTF-16 escapes.
    if tool == "Write" && display.diff.is_none() {
        if let (Some(old), Some("")) = (view["originalFile"].as_str(), view["content"].as_str()) {
            display.diff =
                client::adapter::tool_display::wire_diff(old, "", view["filePath"].as_str());
        }
    }
    if result_json.starts_with('{') && result_json.ends_with('}') && result_json.len() > 2 {
        use std::fmt::Write;
        result_json.pop();
        write!(result_json, r#","_lingxiTurnSnapshot":"{token}"}}"#).expect("writing to a String");
    }
}

impl Owner {
    fn receipt(&self, request: &Request) -> Option<Utf16JsonProjection> {
        let id = request.operation_id?;
        let last = self.last.lock().unwrap();
        let (prior, result) = last.as_ref()?;
        (prior.operation_id == Some(id)
            && prior.snapshot == request.snapshot
            && prior.session_id == request.session_id
            && prior.ids == request.ids)
            .then(|| result.clone())
    }
}

impl BridgeConnection {
    // Only session.start may re-enter the plugin queue. A file writer must
    // hold the idle handoff without ever advertising a session transition.
    fn try_snapshot_lock(&self) -> Option<tokio::sync::OwnedMutexGuard<()>> {
        let lock = self.turn_handoff.clone().try_lock_owned().ok()?;
        if self.turn_running.load(Ordering::SeqCst) || self.transition_active.load(Ordering::SeqCst)
        {
            return None;
        }
        Some(lock)
    }

    pub(crate) async fn bind_turn_files(&self, runtime: &Arc<DesktopRuntime>) {
        let _ = self.turn_files.set(Owner {
            runtime: Arc::downgrade(runtime),
            session_id: runtime.orchestrator.current_session_id().await.as_uuid(),
            root: runtime.session_cwd.project_root(),
            last: Mutex::new(None),
        });
    }

    pub(super) async fn turn_file_request(
        &self,
        params: &Utf16JsonProjection,
        out: &FrameSink,
    ) -> Result<Utf16JsonProjection, String> {
        let owner = self.turn_files.get().ok_or("no snapshot owner")?;
        let runtime = owner.runtime.upgrade().ok_or("no snapshot owner")?;
        let history = runtime.file_history.clone();
        if let Some(count) = params.array_len("/entries") {
            let batch = read_batch(params, count)?;
            if batch.session_id != owner.session_id {
                return Err("snapshot owner changed".into());
            }
            return tokio::task::spawn_blocking(move || {
                let states = batch
                    .entries
                    .iter()
                    .map(|key| {
                        history
                            .turn_snapshots
                            .request(key.snapshot, &key.ids, Action::State)
                    })
                    .collect::<Vec<_>>();
                serialize_source(&states)
            })
            .await
            .map_err(|_| "snapshot worker failed")?;
        }
        IdBudget::default().check(params, "/ids")?;
        let request: Request = deserialize_source(params)?;
        if request.session_id != owner.session_id {
            return serialize_source(&Outcome::Unavailable);
        }
        if let Some(result) = owner.receipt(&request) {
            return Ok(result);
        }
        let mutation = !matches!(request.action, Action::State);
        if !mutation && request.operation_id.is_some() {
            return serialize_source(&Outcome::Conflict);
        }
        let lease = if mutation {
            let Some(lock) = self.try_snapshot_lock() else {
                return serialize_source(&Outcome::Conflict);
            };
            // No suspension between registering work and handing the lease to
            // the worker. Disconnect can stop polling this future while it drains.
            if runtime.orchestrator.current_session_id().await.as_uuid() != request.session_id
                || runtime.session_cwd.project_root() != owner.root
                || !runtime.orchestrator.workspace_trusted().await
            {
                return serialize_source(&Outcome::Unavailable);
            }
            // Register before releasing admission. A new hello must wait for
            // this file writer even if the original request future is dropped.
            let _admission = self.connection_admission.lock().await;
            let Ok(current) = self.out.try_lock() else {
                return serialize_source(&Outcome::Conflict);
            };
            if !self.handshaken.load(Ordering::SeqCst)
                || current
                    .as_ref()
                    .is_none_or(|active| !active.same_channel(out))
            {
                return Err("snapshot connection changed".into());
            }
            let work = self
                .metadata_work
                .begin()
                .ok_or("snapshot writer unavailable")?;
            Some((lock, work))
        } else {
            None
        };
        let binding = self.turn_files.clone();
        tokio::task::spawn_blocking(move || {
            let _lease = lease;
            let outcome =
                history
                    .turn_snapshots
                    .request(request.snapshot, &request.ids, request.action);
            let result = serialize_source(&outcome)?;
            if mutation && request.operation_id.is_some() {
                *binding
                    .get()
                    .expect("bound snapshot owner")
                    .last
                    .lock()
                    .unwrap() = Some((request, result.clone()));
            }
            Ok(result)
        })
        .await
        .map_err(|_| "snapshot worker failed")?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use client::protocol::events::{CostDto, TurnOutcomeDto};
    use lingxi_core::host::{rooted_fs, FileHistorySink};

    #[tokio::test]
    async fn restore_holds_idle_handoff_without_allowing_plugin_reentry() {
        let connection = BridgeConnection::new();
        let guard = connection.try_snapshot_lock().unwrap();
        assert!(!connection.transition_active.load(Ordering::SeqCst));
        assert!(connection.turn_handoff.try_lock().is_err());
        assert!(connection.try_snapshot_lock().is_none());
        drop(guard);
        connection.turn_running.store(true, Ordering::SeqCst);
        assert!(connection.try_snapshot_lock().is_none());
        connection.turn_running.store(false, Ordering::SeqCst);
        assert!(connection.try_snapshot_lock().is_some());
    }

    #[test]
    fn batches_share_the_id_budget_and_cannot_request_writes() {
        let entry = |ids: Vec<String>| serde_json::json!({"snapshot": Uuid::new_v4(), "ids":ids});
        let batch = |entries: Vec<serde_json::Value>| {
            let params = serialize_source(
                &serde_json::json!({"session_id":Uuid::new_v4(), "entries":entries}),
            )
            .unwrap();
            read_batch(&params, entries.len())
        };
        let key = entry(vec!["a".into()]);
        assert_eq!(batch(vec![key.clone(); 16]).unwrap().entries.len(), 16);
        assert!(batch(vec![key.clone(); 17]).is_err());
        assert!(batch(vec![entry(vec!["a".into(); MAX_TOOL_IDS]), key.clone()]).is_err());
        assert!(batch(vec![entry(vec!["中".repeat(171)])]).is_err());
        assert!(batch(vec![
            entry(vec!["a".repeat(MAX_ID_BYTES); MAX_IDS_BYTES / MAX_ID_BYTES]),
            key.clone()
        ])
        .is_err());
        let mut mutation = key;
        mutation["action"] = "undo".into();
        assert!(batch(vec![mutation]).is_err());
    }

    #[test]
    fn receipt_requires_matching_operation_owner_snapshot_and_ids() {
        let mut request = Request {
            session_id: Uuid::new_v4(),
            snapshot: Uuid::new_v4(),
            ids: vec!["one".into()],
            action: Action::State,
            operation_id: Some(Uuid::new_v4()),
        };
        let previous = Request {
            ids: request.ids.clone(),
            action: Action::Undo,
            ..request
        };
        let owner = Owner {
            runtime: Weak::new(),
            session_id: request.session_id,
            root: Default::default(),
            last: Mutex::new(Some((previous, serialize_source(&Outcome::Redo).unwrap()))),
        };
        assert_eq!(
            owner.receipt(&request).unwrap().string_at("/turnAction"),
            Some("redo")
        );
        request.ids.push("two".into());
        assert!(owner.receipt(&request).is_none());
        request.ids.pop();
        request.snapshot = Uuid::new_v4();
        assert!(owner.receipt(&request).is_none());
    }

    #[test]
    fn empty_write_and_clear_share_one_complete_receipt() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let history = session::FileHistory::new(root.clone(), Uuid::new_v4().to_string());
        let snapshots = &history.turn_snapshots;
        observe_turn(
            snapshots,
            &root,
            &ClientEvent::TurnStarted { turn_id: None },
        );
        let mut tokens = Vec::new();
        for (id, prior) in [("new", None), ("clear", Some("hello\r\n"))] {
            let path = root.join(id);
            if let Some(bytes) = prior {
                std::fs::write(&path, bytes).unwrap();
            }
            let expected = prior.map_or(rooted_fs::RootedWriteExpectation::Missing, |value| {
                rooted_fs::RootedWriteExpectation::from_bytes(value.as_bytes())
            });
            let receipt = rooted_fs::write_file_after_permission_checked(
                &root,
                std::path::Path::new(id),
                &path,
                &path,
                b"",
                &expected,
            )
            .unwrap();
            history.committed_edit(
                id,
                &path,
                prior.map(|s| s.as_bytes().to_vec()),
                Vec::new(),
                &receipt,
            );
            let data = serde_json::json!({"filePath":id,"originalFile":prior,"content":""});
            let mut event = ClientEvent::ToolUseResult {
                id: id.into(),
                tool: "Write".into(),
                is_error: false,
                result_json: data.to_string(),
                display: client::adapter::tool_display::lower_tool_result_display(
                    "Write",
                    Some(&serde_json::json!({"file_path":id,"content":""})),
                    &data,
                    false,
                ),
            };
            if id == "new" {
                let mut escaped = event.clone();
                if let ClientEvent::ToolUseResult { result_json, .. } = &mut escaped {
                    *result_json = r#"{"content":"\ud800"}"#.into();
                }
                decorate_result(snapshots, &mut escaped, &serde_json::Value::Null);
                if let ClientEvent::ToolUseResult { result_json, .. } = escaped {
                    let parsed = Utf16JsonProjection::parse(&result_json).unwrap();
                    assert_eq!(parsed.string_units("/content").unwrap(), vec![0xd800]);
                    assert!(parsed.string_at("/_lingxiTurnSnapshot").is_some());
                }
            }
            decorate_result(snapshots, &mut event, &data);
            let ClientEvent::ToolUseResult {
                result_json,
                display,
                ..
            } = event
            else {
                unreachable!()
            };
            let value: serde_json::Value = serde_json::from_str(&result_json).unwrap();
            tokens.push(
                value["_lingxiTurnSnapshot"]
                    .as_str()
                    .unwrap()
                    .parse::<Uuid>()
                    .unwrap(),
            );
            if prior.is_some() {
                assert_eq!(display.diff.unwrap().removals, 1);
            }
        }
        assert_eq!(tokens[0], tokens[1]);
        observe_turn(
            snapshots,
            &root,
            &ClientEvent::TurnEnded {
                outcome: TurnOutcomeDto::EndTurn,
                stop_reason: None,
                cost: CostDto {
                    total_usd: 0.,
                    input_tokens: 0,
                    output_tokens: 0,
                    api_calls: 0,
                    session_duration_secs: 0,
                    formatted: String::new(),
                    by_account: vec![],
                },
            },
        );
        let ids = ["new".into(), "clear".into()];
        let undo = snapshots.request(tokens[0], &ids, Action::Undo);
        assert_eq!(
            serde_json::to_value(undo).unwrap(),
            serde_json::json!({"turnAction":"redo"})
        );
        assert!(!root.join("new").exists());
        assert_eq!(std::fs::read(root.join("clear")).unwrap(), b"hello\r\n");
        assert_eq!(
            snapshots.request(tokens[0], &ids, Action::Redo),
            Outcome::Undo
        );
        assert_eq!(std::fs::read(root.join("new")).unwrap(), b"");
        assert_eq!(std::fs::read(root.join("clear")).unwrap(), b"");
    }
}
