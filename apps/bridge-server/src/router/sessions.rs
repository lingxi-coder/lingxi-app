use super::EngineCommandRouter;
use client::adapter::activity::summarize_activity_line;
use client::adapter::ClientEventSink;
use client::protocol::events::ClientEvent;
use client::protocol::events::ErrorKindDto;
use client::protocol::listings::SessionAgentSummaryDto;
use client::protocol::text::ClientTextDto;
use lingxi_core::host::task_registry::TaskListFilter;
use lingxi_core::types::utf16_json::Utf16JsonProjection;
use std::borrow::Cow;

pub(super) fn session_agent_activity(
    messages: &[client::protocol::message::MessageDto],
) -> Option<ClientTextDto> {
    messages
        .iter()
        .rev()
        .flat_map(|message| message.blocks.iter().rev())
        .find_map(|block| {
            let units: Cow<'_, [u16]> = match block {
                client::protocol::message::MessageBlockDto::Text { text } => {
                    Cow::Borrowed(&text.code_units)
                }
                client::protocol::message::MessageBlockDto::Thinking { thinking, .. } => {
                    Cow::Owned(thinking.encode_utf16().collect())
                }
                client::protocol::message::MessageBlockDto::ToolUse { tool, .. }
                | client::protocol::message::MessageBlockDto::ToolResult { tool, .. } => {
                    Cow::Owned(tool.encode_utf16().collect())
                }
                _ => return None,
            };
            summarize_activity_line(&units)
        })
}

pub(super) async fn read_session_agent_summary(
    agent_id: String,
    root: &std::path::Path,
    path: &std::path::Path,
    raw: &[u8],
) -> Option<SessionAgentSummaryDto> {
    // The roster only shows the newest activity block. Lower a newline-aligned
    // tail first; parse the whole transcript only when that tail has none.
    let messages = {
        const ACTIVITY_TAIL_BYTES: usize = 65_536;
        if raw.len() <= ACTIVITY_TAIL_BYTES {
            harness_runtime::desktop::session_agents::lower_transcript(raw)
        } else {
            let start = raw.len() - ACTIVITY_TAIL_BYTES;
            let aligned = raw[start..]
                .iter()
                .position(|byte| *byte == b'\n')
                .map_or(raw.len(), |index| start + index + 1);
            let tail = harness_runtime::desktop::session_agents::lower_transcript(&raw[aligned..]);
            if session_agent_activity(&tail).is_some() {
                tail
            } else {
                harness_runtime::desktop::session_agents::lower_transcript(raw)
            }
        }
    };
    let mut status = "unknown".to_string();
    let mut name = None;
    let mut agent_type = None;
    let mut model = None;
    let mut model_profile = None;
    let mut report_delivery = None;
    for line in raw
        .split(|byte| *byte == b'\n')
        .rev()
        .filter(|line| !line.is_empty())
    {
        let Ok(source) = std::str::from_utf8(line)
            .map_err(|error| error.to_string())
            .and_then(|line| Utf16JsonProjection::parse(line).map_err(|error| error.to_string()))
        else {
            continue;
        };
        name = source
            .subprojection("/agent_name")
            .ok()
            .and_then(|value| ClientTextDto::from_projection(&value).ok())
            .filter(|value| !value.code_units.is_empty())
            .or(name);
        let value =
            lingxi_core::types::exact_json::parse_exact_json(std::str::from_utf8(line).ok()?)
                .ok()?
                .value;
        agent_type = value
            .get("agent_type")
            .and_then(serde_json::Value::as_str)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned)
            .or(agent_type);
        model = value
            .get("model")
            .and_then(serde_json::Value::as_str)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned)
            .or(model);
        model_profile = value
            .get("model_profile")
            .and_then(serde_json::Value::as_str)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned)
            .or(model_profile);
        if let Some(value) = value.get("status").and_then(serde_json::Value::as_str) {
            status = match value {
                // The TRANSCRIPT's own rest marker (`agent_idle`, written by
                // `agent::transcript::record_terminal`) is an engine-internal
                // word. Translate it here rather than letting it reach a
                // client: on the wire a parked agent is `completed`, exactly
                // like claude-code's row. `harness-runtime::mobile` already does this at
                // its own read-back; the desktop path did not, so one agent
                // reached the panel as `idle` here and `completed` from the
                // live observer.
                "idle" => "completed".to_string(),
                "completed" | "failed" | "killed" | "cancelled" | "running" => value.to_string(),
                _ => "unknown".to_string(),
            };
            break;
        }
    }
    if let Some(parent) = path.parent() {
        let row_path = session::agent_rows::row_path(parent, &agent_id);
        let row = if row_path.strip_prefix(root).is_ok() {
            // `read_row` validates and reconstructs the current typed snapshot,
            // including its content-addressed spawn payload and attachments.
            session::agent_rows::read_row(parent, &agent_id).await
        } else {
            None
        };
        if let Some(row) = row {
            report_delivery = row
                .handback_state
                .as_ref()
                .and_then(|state| state.delivery_status().map(str::to_owned));
            name = name
                .or_else(|| row.request.name.map(ClientTextDto::from))
                .or_else(|| {
                    row.request
                        .description
                        .as_ref()
                        .and_then(|source| ClientTextDto::from_projection(source).ok())
                });
            agent_type = agent_type.or_else(|| {
                (!row.request.subagent_type.is_empty()).then_some(row.request.subagent_type)
            });
            model = model.or(row.request.model);
            model_profile = model_profile.or(row.request.model_profile);
            if status == "running" {
                // A row on disk means the agent is parked and resumable, which
                // on the wire is `completed` — not the footer-group word.
                status = "completed".to_string();
            }
        }
    }
    let agent_type = agent_type.unwrap_or_else(|| "unknown".to_string());
    let name = name
        .or_else(|| (agent_type != "unknown").then(|| ClientTextDto::from(agent_type.clone())))
        .unwrap_or_else(|| {
            agent_id
                .strip_prefix("agent:")
                .unwrap_or(&agent_id)
                .chars()
                .take(8)
                .collect::<String>()
                .into()
        });
    let updated_at_ms = tokio::fs::symlink_metadata(path)
        .await
        .ok()
        .filter(|metadata| metadata.is_file())
        .and_then(|metadata| metadata.modified().ok())
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .and_then(|duration| u64::try_from(duration.as_millis()).ok());
    Some(SessionAgentSummaryDto {
        report_delivery,
        agent_id,
        name,
        agent_type,
        model,
        model_profile,
        status,
        latest_activity: session_agent_activity(&messages),
        updated_at_ms,
    })
}

impl EngineCommandRouter {
    /// A pull roster ends with its coordinator count, allowing the host to
    /// reconcile missed worker completions without changing engine ownership.
    pub(super) async fn emit_coordinator_snapshot(&self, sink: &dyn ClientEventSink) {
        let Some(registry) = &self.team_registry else {
            return;
        };
        let workers = registry.list_workers().await;
        // Mirror TeamRegistry::active_worker_count from the same roster read:
        // idle teammates still own their scope and can receive more work.
        let active_workers = u32::try_from(
            workers
                .iter()
                .filter(|worker| {
                    matches!(
                        worker.status.as_str(),
                        "idle" | "working" | "awaiting_message"
                    )
                })
                .count(),
        )
        .unwrap_or(u32::MAX);
        for worker in workers {
            sink.emit(ClientEvent::CoordinatorWorker {
                worker: client::protocol::listings::CoordinatorWorkerDto {
                    agent_id: worker.agent_id,
                    name: worker.name,
                    agent_type: worker.agent_type,
                    status: worker.status,
                },
            })
            .await;
        }
        sink.emit(ClientEvent::CoordinatorStatus {
            active_workers,
            team: registry.team_name().await,
        })
        .await;
    }

    /// Enumerate the real persisted JSONL catalog. A missing/empty store is a
    /// successful empty listing; other loader failures are surfaced as a
    /// recoverable client error without leaking filesystem details.
    pub(super) async fn emit_session_list(
        &self,
        limit: usize,
        mode: Option<client::protocol::listings::SessionModeDto>,
        sink: &dyn ClientEventSink,
    ) {
        let Some(store) = self.session_store.as_ref() else {
            sink.emit(ClientEvent::SessionList {
                sessions: Vec::new(),
            })
            .await;
            return;
        };

        match session::jsonl::list_recent_sessions_in_scope_with_mode(
            &store.lingxi_home,
            &store.current_cwd(),
            session::jsonl::SessionDiscoveryScope::Current,
            limit,
            store.fs.clone(),
            mode.map(|mode| match mode {
                client::protocol::listings::SessionModeDto::Chat => {
                    session::jsonl::SessionMode::Chat
                }
                client::protocol::listings::SessionModeDto::Code => {
                    session::jsonl::SessionMode::Code
                }
            }),
        )
        .await
        {
            Ok(catalog) => {
                let sessions = catalog
                    .sessions
                    .iter()
                    .map(client::adapter::lowering::lower_session_metadata)
                    .collect();
                sink.emit(ClientEvent::SessionList { sessions }).await;
                if catalog.skipped_files > 0 {
                    tracing::warn!(
                        skipped_files = catalog.skipped_files,
                        "bridge-server: unreadable sessions skipped"
                    );
                    sink.emit(ClientEvent::Error {
                        kind: ErrorKindDto::Internal,
                        message: "Some unreadable sessions were skipped. Repair or remove damaged session files, then retry.".to_string().into(),
                    })
                    .await;
                }
            }
            Err(session::jsonl::LoaderError::EmptyDirectory) => {
                sink.emit(ClientEvent::SessionList {
                    sessions: Vec::new(),
                })
                .await;
            }
            Err(error) => {
                tracing::warn!(%error, "bridge-server: session catalog unavailable");
                sink.emit(ClientEvent::Error {
                    kind: ErrorKindDto::Internal,
                    message: "session catalog is unavailable. Repair or remove unreadable session files, then retry.".to_string().into(),
                })
                .await;
            }
        }
    }
    /// Emit the real session-agent roster. `main` is included for protocol
    /// parity with mobile; Electron filters it from the Agents section because
    /// the main conversation already occupies the central Stage.
    pub(super) async fn emit_session_agent_list(&self, sink: &dyn ClientEventSink) {
        let Some(store) = self.session_store.as_ref() else {
            sink.emit(ClientEvent::Error {
                kind: ErrorKindDto::Internal,
                message:
                    "session agent listing unavailable: persisted session store is unavailable"
                        .to_string()
                        .into(),
            })
            .await;
            return;
        };
        let session_id = self.handle.current_session_id().await;
        let status = if self.is_turn_active() {
            "running"
        } else {
            "idle"
        };
        let model_snapshot = self.handle.get_status_snapshot().await;
        let mut agents = vec![SessionAgentSummaryDto {
            report_delivery: None,
            agent_id: "main".to_string(),
            name: "Main agent".into(),
            agent_type: "main".to_string(),
            model: Some(model_snapshot.model),
            model_profile: model_snapshot.model_profile,
            status: status.to_string(),
            latest_activity: None,
            updated_at_ms: None,
        }];
        let dir = store.subagents_dir(&session_id.as_uuid().to_string());
        let mut unreadable = 0usize;
        match harness_runtime::desktop::session_agents::collect_transcript_paths(&dir).await {
            Ok(paths) => {
                for path in paths {
                    let Some(agent_id) =
                        harness_runtime::desktop::session_agents::agent_id_from_path(&path)
                    else {
                        continue;
                    };
                    let raw = match harness_runtime::desktop::session_agents::read_transcript(
                        &dir, &path,
                    )
                    .await
                    {
                        Ok(raw) => raw,
                        Err(error) => {
                            unreadable = unreadable.saturating_add(1);
                            tracing::warn!(%error, "bridge-server: session agent transcript unreadable");
                            continue;
                        }
                    };
                    if let Some(line) =
                        harness_runtime::desktop::session_agents::first_corrupt_transcript_line(
                            &raw,
                        )
                    {
                        unreadable = unreadable.saturating_add(1);
                        tracing::warn!(
                            line,
                            "bridge-server: corrupt session agent transcript skipped"
                        );
                        continue;
                    }
                    if let Some(summary) =
                        read_session_agent_summary(agent_id, &dir, &path, &raw).await
                    {
                        agents.push(summary);
                    }
                }
            }
            Err(error) => {
                unreadable = unreadable.saturating_add(1);
                tracing::warn!(%error, "bridge-server: session agent transcript directory unreadable");
            }
        }
        // Claude 2.1.269 background_tasks_changed is a process-scoped level:
        // restarting clears liveness; reconnecting to this process retains it.
        // Read live facts AFTER the disk walk so terminal pushes win over an
        // older running JSONL record. Listing never rewrites transcript bytes.
        let tasks = self.tasks.list(TaskListFilter::default()).await;
        let observed = self
            .session_agent_observer
            .as_ref()
            .map(|observer| observer.snapshot(&session_id.as_uuid().to_string()))
            .unwrap_or_default();
        // Allocation can precede its first JSONL append.
        for current in observed.values() {
            if !agents
                .iter()
                .any(|agent| agent.agent_id == current.agent_id)
            {
                agents.push(current.clone());
            }
        }
        for agent in &mut agents[1..] {
            let current = observed.get(&agent.agent_id);
            if let Some(current) = current {
                // Observer is sampled after the task read. This includes idle:
                // Completed can reach the observer before the task consumer
                // parks its row. The runner publishes resumed input before a
                // new provider query, so that edge also has an observation.
                *agent = current.clone();
                continue;
            }
            let task = tasks.as_ref().ok().and_then(|rows| {
                rows.iter().find(|row| {
                    row.task_type == "local_agent"
                        && row.owner_agent_id.as_deref() == Some(agent.agent_id.as_str())
                })
            });
            if let Some(task) = task {
                // Hosts without the observer still use the current registry,
                // never historical transcript status, for live workers.
                agent.status = if task.is_parked {
                    // Parked is `completed` on the wire, same as the two
                    // read-back paths above.
                    "completed"
                } else {
                    task.status.as_str()
                }
                .to_string();
            } else if matches!(agent.status.as_str(), "running" | "pending") {
                if tasks.is_ok() {
                    agent.status = "cancelled".to_string();
                    agent.latest_activity = Some("Interrupted when the engine stopped.".into());
                } else {
                    agent.status = "unknown".to_string();
                    agent.latest_activity =
                        Some("Unable to verify whether this agent is still running.".into());
                }
            }
        }
        agents[1..].sort_by_key(|agent| std::cmp::Reverse(agent.updated_at_ms));
        sink.emit(ClientEvent::SessionAgentList {
            session_id: session_id.as_uuid().to_string(),
            agents,
        })
        .await;
        if unreadable > 0 {
            sink.emit(ClientEvent::Error {
                kind: ErrorKindDto::Internal,
                message: format!(
                    "{unreadable} unreadable or corrupt session agent transcript(s) were skipped"
                )
                .into(),
            })
            .await;
        }
    }
    /// Read one agent's complete transcript with an append-only revision. The
    /// requested id is validated before path lookup and the result is dropped
    /// if the session changed while the filesystem read was in flight.
    pub(super) async fn emit_session_agent_transcript(
        &self,
        agent_id: String,
        sink: &dyn ClientEventSink,
    ) {
        let Some(store) = self.session_store.as_ref() else {
            sink.emit(ClientEvent::Error {
                kind: ErrorKindDto::Internal,
                message:
                    "session agent transcript unavailable: persisted session store is unavailable"
                        .to_string()
                        .into(),
            })
            .await;
            return;
        };
        let requested_session_id = self.handle.current_session_id().await;
        let (messages, revision, next_message_index) = if agent_id == "main" {
            let uuid = requested_session_id.as_uuid();
            let replay = async {
                let (selected, source, loaded) = session::jsonl::load_routed_session_with_source(
                    &store.lingxi_home,
                    &store.current_cwd(),
                    uuid,
                    store.fs.clone(),
                )
                .await?;
                let replayed = orchestrator::resume::replay_prepared_session(
                    selected, &source, &loaded, uuid,
                )?;
                Ok::<_, orchestrator::ResumeError>((replayed, source))
            }
            .await;
            match replay {
                Ok((replayed, source)) => {
                    let path = store.main_transcript_path(&uuid.to_string());
                    // A routed lookup can select another worktree. Only reuse bytes
                    // when they belong to the active writer's transcript.
                    let raw = if replayed.transcript_path == path {
                        Ok(source.into_bytes())
                    } else {
                        drop(source);
                        tokio::fs::read(&path).await
                    };
                    let revision = match raw {
                        Ok(raw) => {
                            harness_runtime::desktop::session_agents::transcript_revision(&raw)
                        }
                        Err(error) => {
                            tracing::warn!(%error, "bridge-server: main transcript unreadable");
                            sink.emit(ClientEvent::Error {
                                kind: ErrorKindDto::Internal,
                                message:
                                    "load main agent transcript failed: transcript is unreadable"
                                        .into(),
                            })
                            .await;
                            return;
                        }
                    };
                    let Some(writer) = store.transcript_writer.as_ref() else {
                        sink.emit(ClientEvent::Error {
                            kind: ErrorKindDto::Internal,
                            message: "main transcript identity owner is unavailable".into(),
                        })
                        .await;
                        return;
                    };
                    let snapshot = async {
                        let identities = harness_runtime::session_agent_transcript::session_identity_snapshot_for_path(writer, &path).await?;
                        let rows = harness_runtime::session_agent_transcript::parse_main_session_agent_message_rows(&replayed, &identities)?;
                        Ok::<_, String>((rows, identities.next_message_index))
                    }.await;
                    let (rows, next) = match snapshot {
                        Ok(value) => value,
                        Err(message) => {
                            sink.emit(ClientEvent::Error {
                                kind: ErrorKindDto::Internal,
                                message: message.into(),
                            })
                            .await;
                            return;
                        }
                    };
                    (rows, revision, next)
                }
                Err(error) => {
                    sink.emit(ClientEvent::Error {
                        kind: ErrorKindDto::Internal,
                        message: format!("load main agent transcript failed: {error}").into(),
                    })
                    .await;
                    return;
                }
            }
        } else {
            let Some(parsed) = lingxi_core::types::AgentId::parse_prefixed(&agent_id) else {
                sink.emit(ClientEvent::Error {
                    kind: ErrorKindDto::Protocol,
                    message: format!("malformed session agent id: {agent_id:?}").into(),
                })
                .await;
                return;
            };
            let dir = store.subagents_dir(&requested_session_id.as_uuid().to_string());
            let path = match harness_runtime::desktop::session_agents::find_transcript_path(
                &dir,
                &parsed.to_string(),
            )
            .await
            {
                Ok(path) => path,
                Err(error) => {
                    sink.emit(ClientEvent::Error {
                        kind: ErrorKindDto::Internal,
                        message: format!("load session agent transcript failed: {error}").into(),
                    })
                    .await;
                    return;
                }
            };
            let transcript_path = path.clone();
            let raw = match path {
                Some(path) => {
                    match harness_runtime::desktop::session_agents::read_transcript(&dir, &path)
                        .await
                    {
                        Ok(raw) => raw,
                        Err(error) => {
                            tracing::warn!(%error, "bridge-server: session agent transcript unreadable");
                            sink.emit(ClientEvent::Error {
                                kind: ErrorKindDto::Internal,
                                message:
                                    "load session agent transcript failed: transcript is unreadable"
                                        .to_string()
                                        .into(),
                            })
                            .await;
                            return;
                        }
                    }
                }
                None => {
                    // A persistent runner can be visible in the live roster
                    // before its first JSONL append reaches disk. Treat that
                    // narrow startup window as a quiet retry; surfacing a
                    // rejected command here makes the renderer's poll loop
                    // append the same "not found" row every tick. Historical
                    // ids still take the explicit error path below.
                    if self.has_live_session_agent_task(&agent_id).await {
                        tracing::debug!(
                            %agent_id,
                            "session agent transcript is not on disk yet; retrying"
                        );
                        return;
                    }
                    sink.emit(ClientEvent::Error {
                        kind: ErrorKindDto::Rejected,
                        message: "session agent transcript was not found".to_string().into(),
                    })
                    .await;
                    return;
                }
            };
            let rows =
                match harness_runtime::session_agent_transcript::parse_session_agent_message_rows(
                    &raw,
                ) {
                    Ok(rows) => rows,
                    Err(message) => {
                        sink.emit(ClientEvent::Error { kind: ErrorKindDto::Internal, message: format!("load session agent transcript failed: transcript is corrupt ({message})").into() }).await;
                        return;
                    }
                };
            let next = match harness_runtime::session_agent_transcript::read_session_agent_next_message_index(
                store.fs.as_ref(), transcript_path.as_deref().expect("validated transcript path"),
            ).await {
                Ok(next) => next,
                Err(error) => {
                    sink.emit(ClientEvent::Error { kind: ErrorKindDto::Internal, message: error.to_string().into() }).await;
                    return;
                }
            };
            (
                rows,
                harness_runtime::desktop::session_agents::transcript_revision(&raw),
                next,
            )
        };
        if self.handle.current_session_id().await != requested_session_id {
            return;
        }
        sink.emit(ClientEvent::SessionAgentTranscript {
            session_id: requested_session_id.as_uuid().to_string(),
            agent_id,
            next_message_index,
            messages,
            revision,
        })
        .await;
    }
    /// Whether a missing transcript belongs to a currently live background
    /// agent. The task registry is the authoritative bridge-side view during
    /// the short allocation→first-write window; a parked agent remains
    /// resumable even though its task status is terminal.
    pub(super) async fn has_live_session_agent_task(&self, agent_id: &str) -> bool {
        self.tasks
            .list(TaskListFilter::default())
            .await
            .ok()
            .is_some_and(|rows| {
                rows.into_iter().any(|row| {
                    row.task_type == "local_agent"
                        && row.owner_agent_id.as_deref() == Some(agent_id)
                        && (row.is_parked
                            || matches!(row.status.as_str(), "pending" | "running" | "paused"))
                })
            })
    }
}
