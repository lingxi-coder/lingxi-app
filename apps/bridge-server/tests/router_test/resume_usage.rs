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

        let handle = Arc::new(ResumingHandle::new());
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
    let session_id = uuid::Uuid::new_v4().to_string();
    handle.set_status_snapshot(StatusSnapshot {
        session_id: session_id.clone(),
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
    assert_eq!(report["sessionId"], session_id);
    assert_eq!(report["input"], 270);
    assert_eq!(report["output"], 34);
    assert_eq!(report["cacheRead"], 200);
    assert_eq!(report["calls"], 2);
    assert!(report["account"].is_null());
}
