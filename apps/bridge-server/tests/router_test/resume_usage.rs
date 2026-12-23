//! Resume snapshots must cross the production WebSocket event ownership filter.
use super::*;

#[tokio::test]
async fn resume_usage_snapshot_crosses_idle_websocket_and_late_usage_stays_filtered() {
    for input in [Some(1200_u64), Some(0), None] {
        let root = tempfile::tempdir().unwrap();
        let session_id = seed_replay_session(root.path());
        let cwd = root.path().to_string_lossy().into_owned();
        let home = root.path().join(".lingxi");
        let path = home
            .join("projects")
            .join(session::jsonl::project_dir_name(&cwd))
            .join(format!("{session_id}.jsonl"));
        let mut rows: Vec<serde_json::Value> = std::fs::read_to_string(&path)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        rows.last_mut().unwrap()["message"]["usage"] =
            input.map_or(serde_json::Value::Null, |input| {
                serde_json::json!({"input_tokens":input, "output_tokens":0,
                "cache_read_input_tokens":0, "cache_creation_input_tokens":0})
            });
        std::fs::write(
            &path,
            rows.iter()
                .map(|row| format!("{row}\n"))
                .collect::<String>(),
        )
        .unwrap();

        use lingxi_core::host::orchestrator::AccountUsageRow;
        use lingxi_core::host::provider_accounts::{AccountAuthKind, AccountUsageAttribution};
        let mut handle = ResumingHandle::new();
        // Include a mismatching ledger to ensure a previous session cannot leak.
        handle.restored_cost = Some(CostSnapshot {
            session_id: if input == Some(0) {
                handle.session_id
            } else {
                lingxi_core::types::SessionId::from_uuid(session_id.parse().unwrap())
            },
            by_account: vec![AccountUsageRow {
                attribution: Some(AccountUsageAttribution {
                    provider_id: "openai".into(),
                    account_id: "account-a".into(),
                    identity_generation: 2,
                    auth_kind: AccountAuthKind::OAuth,
                    credential_slot: "private-slot".into(),
                }),
                model: "model-a".into(),
                input_tokens: 5000,
                output_tokens: 315,
                cache_read_input_tokens: 20,
                cache_creation_input_tokens: 0,
                reasoning_tokens: 0,
                web_search_requests: 0,
                total_nano_usd: 123,
                request_count: 3,
            }],
            ..Default::default()
        });
        let handle = Arc::new(handle);
        let router = EngineCommandRouter::new(
            handle.clone(),
            Arc::new(MockTaskRegistry { rows: vec![] }),
            None,
            None,
        )
        .with_session_store(SessionStoreContext::new(
            home,
            cwd,
            Arc::new(NativeFileSystem::new(root.path().to_path_buf())),
        ));
        let connection = BridgeConnection::new()
            .bind(
                Arc::new(AdapterPermissionGate::new(Arc::new(NoopPermissionSink))),
                Arc::new(NoopTurnDriver),
            )
            .bind_router(Arc::new(router));
        let live_output = client::adapter::AdapterOutputStream::new(connection.event_sink());
        let endpoint = McpEndpoint::start_on_ephemeral_port_with_pump(Arc::new(connection))
            .await
            .unwrap();
        endpoint.set_auth_token(E2E_TOKEN.to_string());
        let mut ws = connect(endpoint.port()).await;
        send_hello(&mut ws).await;
        send_command(
            &mut ws,
            &ClientCommand::ResumeSession {
                session_id: session_id.clone(),
                cwd: None,
                expected_mode: client::protocol::listings::SessionModeDto::Code,
            },
        )
        .await;

        assert!(matches!(next_frame(&mut ws).await,
            Frame::Event(ClientEvent::SessionResumed { session_id: actual, .. }) if actual == session_id));
        if input != Some(0) {
            let Frame::Event(ClientEvent::CostUpdate { by_account, .. }) =
                next_frame(&mut ws).await
            else {
                panic!("missing account totals after resume");
            };
            assert_eq!(by_account.len(), 1);
            let row = &by_account[0];
            assert_eq!((row.input_tokens, row.output_tokens), (5000, 315));
            assert_eq!(row.attribution.as_ref().unwrap().identity_generation, 2);
            assert!(!serde_json::to_string(row).unwrap().contains("private-slot"));
        }
        if let Some(input) = input {
            match next_frame(&mut ws).await {
                Frame::Event(ClientEvent::UsageUpdate {
                    input_tokens,
                    output_tokens,
                    cache_read_tokens,
                    cache_creation_tokens,
                    is_snapshot,
                }) => {
                    assert_eq!(
                        (
                            input_tokens,
                            output_tokens,
                            cache_read_tokens,
                            cache_creation_tokens
                        ),
                        (input, 0, 0, 0)
                    );
                    assert_eq!(is_snapshot, Some(true));
                }
                event => {
                    panic!("restored usage must reach the idle client before status, got {event:?}")
                }
            }
        }
        assert!(matches!(
            next_frame(&mut ws).await,
            Frame::Event(ClientEvent::StatusSnapshot { .. })
        ));
        assert!(matches!(
            next_frame(&mut ws).await,
            Frame::Event(ClientEvent::ModelChanged { .. })
        ));

        // Repairing resume must not let late main-turn usage through the normal sink.
        lingxi_core::host::OutputStream::emit_usage(&live_output, 999999, 0, 0, 0).await;
        send_command(
            &mut ws,
            &ClientCommand::RefreshListings {
                which: vec![ListingKindDto::Status],
            },
        )
        .await;
        assert!(
            matches!(
                next_frame(&mut ws).await,
                Frame::Event(ClientEvent::StatusSnapshot { .. })
            ),
            "a stale live usage event must not precede the requested status"
        );
        assert!(handle.resumed.lock().await.is_some());
        endpoint.shutdown().await;
    }
}

#[tokio::test]
async fn slash_usage_returns_the_active_sessions_provider_counters() {
    use lingxi_core::host::{CostSnapshot, SlashDispatchResult, StatusSnapshot};
    let handle = Arc::new(MockOrchestratorHandle::new());
    let session_id = handle.current_session_id().await;
    handle.set_status_snapshot(StatusSnapshot {
        session_id: session_id.to_string(),
        model: "shared-model".into(),
        cwd: "/project".into(),
        ..Default::default()
    });
    handle.set_cost_snapshot(CostSnapshot {
        input_tokens: 50,
        cache_read_tokens: 200,
        cache_creation_tokens: 20,
        output_tokens: 34,
        api_calls: 2,
        ..Default::default()
    });
    let router = router_with(handle, Arc::new(MockTaskRegistry { rows: vec![] }));
    let result = router
        .dispatch_slash(
            "/usage --json".into(),
            tokio_util::sync::CancellationToken::new(),
        )
        .await
        .unwrap();
    let SlashDispatchResult::Handled { display } = result.result else {
        panic!("usage must not start a model turn")
    };
    let report: serde_json::Value = serde_json::from_str(display.string_at("").unwrap()).unwrap();
    assert_eq!(report["sessionId"], session_id.as_uuid().to_string());
    assert_eq!(report["input"], 270);
    assert_eq!(report["output"], 34);
    assert_eq!(report["cacheRead"], 200);
    assert_eq!(report["calls"], 2);
    assert!(report["account"].is_null());
    assert!(report["context"].is_null());
    assert!(result.authority_events.is_empty());
}

#[tokio::test]
async fn usage_summary_fast_path_respects_a_project_command_named_usage() {
    use command_api::model::{CommandSource, SlashCommand};
    let mut registry = command_api::registry::CommandRegistry::new();
    registry.register_command(SlashCommand {
        name: "usage".into(),
        source: CommandSource::Settings(lingxi_core::types::SettingsScope::Project),
        ..Default::default()
    });
    let registry = Arc::new(tokio::sync::RwLock::new(registry));
    let handle = Arc::new(ResumingHandle::new());
    let router = EngineCommandRouter::new(
        handle.clone(),
        Arc::new(MockTaskRegistry { rows: vec![] }),
        Some(Arc::new(MutatingDispatcher {
            registry: registry.clone(),
        })),
        Some(registry),
    );
    let result = router
        .dispatch_slash("/usage --json".into(), Default::default())
        .await
        .unwrap();
    assert!(
        matches!(result.result, SlashDispatchResult::Handled { display } if display.string_at("") == Some("/usage --json"))
    );
    assert_eq!(*handle.usage_reads.lock().await, ["status", "status"]);
}

#[tokio::test]
async fn usage_context_is_read_on_demand_and_rejects_an_obsolete_revision() {
    let handle = Arc::new(ResumingHandle::new());
    let state = Arc::new(Mutex::new(lingxi_core::SessionState::empty(
        handle.session_id,
        "test".into(),
    )));
    let router = Arc::new(
        EngineCommandRouter::new(
            handle.clone(),
            Arc::new(MockTaskRegistry { rows: vec![] }),
            None,
            None,
        )
        .with_usage_session(tui_core::session_usage::LiveSession {
            state: state.clone(),
            cwd: Box::new(|| "/project".into()),
            backend: Box::new(|_| None),
        }),
    );
    let summary = router
        .dispatch_slash("/usage --json".into(), Default::default())
        .await
        .unwrap();
    let SlashDispatchResult::Handled { display } = summary.result else {
        panic!("expected summary")
    };
    let report: serde_json::Value = serde_json::from_str(display.string_at("").unwrap()).unwrap();
    assert!(report["context"].is_null());
    assert_eq!(*handle.usage_reads.lock().await, ["cost"]);
    let revision = &report["contextRevision"];
    assert_eq!(report["sessionId"], handle.session_id.as_uuid().to_string());
    assert_eq!(revision["sessionId"], report["sessionId"]);

    let connection = BridgeConnection::new().bind_router(router.clone());
    let endpoint = McpEndpoint::start_on_ephemeral_port_with_pump(Arc::new(connection))
        .await
        .unwrap();
    endpoint.set_auth_token(E2E_TOKEN.to_string());
    let mut ws = connect(endpoint.port()).await;
    send_hello(&mut ws).await;
    for id in [2, 3] {
        if id == 3 {
            state.lock().await.model = "other".into();
        }
        let request = Frame::Request(BridgeRequest {
            id,
            method: "session_usage_context".into(),
            params: bridge_source(revision),
            trace_context: None,
        });
        ws.send(Message::Text(serde_json::to_string(&request).unwrap()))
            .await
            .unwrap();
        let Frame::Response(reply) = next_frame(&mut ws).await else {
            panic!("expected private reply")
        };
        assert_eq!(reply.id, id);
        if id == 2 {
            assert_eq!(reply.result.unwrap().number_at("/used"), Some(31.0));
        } else {
            assert!(reply.error.is_some());
        }
    }
    assert_eq!(*handle.usage_reads.lock().await, ["cost", "context"]);
    state.lock().await.session_id = lingxi_core::types::SessionId::new();
    let changed = router
        .dispatch_slash("/usage --json".into(), Default::default())
        .await
        .unwrap();
    let SlashDispatchResult::Failed { diagnostic } = changed.result else {
        panic!("expected failed command")
    };
    assert!(diagnostic.string_at("/message").unwrap().contains("/usage"));
    endpoint.shutdown().await;
}
