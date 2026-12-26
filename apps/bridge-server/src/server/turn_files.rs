//! Private Desktop control. File contents and path authority stay with the
//! runtime. The renderer can name only a complete, previously recorded turn.
use super::{
    deserialize_source, serialize_source, BridgeConnection, ClientEvent, Ordering, TransitionScope,
    Utf16JsonProjection,
};
use harness_runtime::desktop::DesktopRuntime;
use lingxi_core::host::OrchestratorHandle;
use session::file_history::turn::{Action, Outcome, TurnSnapshots};
use std::sync::{Arc, OnceLock, Weak};
use uuid::Uuid;

pub(super) struct Owner {
    runtime: Weak<DesktopRuntime>,
    session_id: Uuid,
    root: std::path::PathBuf,
}
pub(super) type Binding = Arc<OnceLock<Owner>>;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    session_id: Uuid,
    snapshot: Uuid,
    ids: Vec<String>,
    action: Action,
}

pub(super) fn observe(binding: &Binding, event: &mut ClientEvent) {
    let Some(owner) = binding.get() else { return };
    let Some(runtime) = owner.runtime.upgrade() else {
        return;
    };
    observe_turn(&runtime.file_history.turn_snapshots, &owner.root, event);
}

fn observe_turn(snapshots: &TurnSnapshots, root: &std::path::Path, event: &mut ClientEvent) {
    match event {
        ClientEvent::TurnStarted { .. } => snapshots.begin(root),
        ClientEvent::TurnEnded { .. } => snapshots.finish(),
        ClientEvent::ToolUseResult {
            id,
            result_json,
            is_error: false,
            display,
            tool,
        } if matches!(tool.as_str(), "Edit" | "Write") => {
            if let Some(token) = snapshots.token_for(id) {
                // Write's input-only display has no diff when clearing a file.
                // Reuse the runtime renderer for its old text. An empty new
                // file has no rows at all but still gets a receipt.
                if tool == "Write" && display.diff.is_none() {
                    if let Ok(value) = serde_json::from_str::<serde_json::Value>(result_json) {
                        if let (Some(old), Some("")) =
                            (value["originalFile"].as_str(), value["content"].as_str())
                        {
                            display.diff = client::adapter::tool_display::wire_diff(
                                old,
                                "",
                                value["filePath"].as_str(),
                            );
                        }
                    }
                }
                // Decorate only the live host copy, never the model result or
                // transcript. Keep the original UTF-16 JSON escapes intact.
                if result_json.starts_with('{') && result_json.len() > 2 {
                    result_json.insert_str(1, &format!(r#""_lingxiTurnSnapshot":"{token}","#));
                }
            }
        }
        _ => {}
    }
}

impl BridgeConnection {
    pub(crate) async fn bind_turn_files(&self, runtime: &Arc<DesktopRuntime>) {
        let _ = self.turn_files.set(Owner {
            runtime: Arc::downgrade(runtime),
            session_id: runtime.orchestrator.current_session_id().await.as_uuid(),
            root: runtime.session_cwd.project_root(),
        });
    }

    pub(super) async fn turn_file_request(
        &self,
        params: &Utf16JsonProjection,
    ) -> Result<Utf16JsonProjection, String> {
        let request: Request = deserialize_source(params)?;
        let owner = self.turn_files.get().ok_or("no snapshot owner")?;
        if request.session_id != owner.session_id {
            return serialize_source(&Outcome::Unavailable);
        }
        let runtime = owner.runtime.upgrade().ok_or("no snapshot owner")?;
        let mutation = !matches!(request.action, Action::State);
        let lease = if mutation {
            let Ok(lock) = self.turn_handoff.clone().try_lock_owned() else {
                return serialize_source(&Outcome::Conflict);
            };
            if self.turn_running.load(Ordering::SeqCst)
                || self.transition_active.load(Ordering::SeqCst)
            {
                return serialize_source(&Outcome::Conflict);
            }
            Some((lock, TransitionScope::begin(&self.transition_active)))
        } else {
            None
        };
        if mutation
            && (runtime.orchestrator.current_session_id().await.as_uuid() != request.session_id
                || runtime.session_cwd.project_root() != owner.root
                || !runtime.orchestrator.workspace_trusted().await)
        {
            return serialize_source(&Outcome::Unavailable);
        }
        let history = runtime.file_history.clone();
        // The writer must retain admission even if the socket disconnects.
        let outcome = tokio::task::spawn_blocking(move || {
            let _lease = lease;
            history
                .turn_snapshots
                .request(request.snapshot, &request.ids, request.action)
        })
        .await
        .map_err(|_| "snapshot worker failed")?;
        serialize_source(&outcome)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use client::protocol::events::{CostDto, TurnOutcomeDto};
    use lingxi_core::host::{rooted_fs, FileHistorySink};

    #[test]
    fn empty_write_and_clear_share_one_complete_receipt() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let history = session::FileHistory::new(root.clone(), Uuid::new_v4().to_string());
        let snapshots = &history.turn_snapshots;
        observe_turn(
            snapshots,
            &root,
            &mut ClientEvent::TurnStarted { turn_id: None },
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
            observe_turn(snapshots, &root, &mut event);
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
            &mut ClientEvent::TurnEnded {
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
