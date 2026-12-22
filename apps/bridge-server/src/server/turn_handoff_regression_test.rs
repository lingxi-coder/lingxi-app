//! Ownership, queued lifecycle, and session-transition admission regressions.
use super::connection_regression_test::{
    captured_sink, connect_authenticated, hello, images, next_frame, Socket,
};
use super::*;
use futures_util::SinkExt;
use std::sync::atomic::AtomicUsize;
use std::time::Duration;
use tokio::sync::{mpsc, Notify};
use tokio_tungstenite::tungstenite::Message;

#[derive(Default)]
struct HandoffRouteProbe {
    prepared_sink: std::sync::Mutex<Option<Arc<dyn ClientEventSink>>>,
    commands: std::sync::Mutex<Vec<(String, bool)>>,
    retries: std::sync::Mutex<Vec<String>>,
}

#[async_trait]
impl CommandRouter for HandoffRouteProbe {
    async fn route(&self, command: ClientCommand, sink: Arc<dyn ClientEventSink>) {
        match command {
            ClientCommand::PrepareSessionHandoff { request_id, .. } => {
                self.commands.lock().unwrap().push((request_id, false));
                *self.prepared_sink.lock().unwrap() = Some(sink);
            }
            ClientCommand::CancelSessionHandoff { request_id } => {
                self.commands
                    .lock()
                    .unwrap()
                    .push((request_id.clone(), true));
                sink.emit(ClientEvent::SessionHandoffFailed {
                    request_id,
                    message: "handoff cancelled".into(),
                })
                .await;
            }
            ClientCommand::RetrySessionHandoff { request_id } => {
                self.retries.lock().unwrap().push(request_id);
            }
            other => panic!("unexpected handoff command: {other:?}"),
        }
    }
}

#[tokio::test]
async fn handoff_routes_while_busy_and_is_independent_of_turn_lifecycle() {
    use client::protocol::listings::SessionModeDto;
    use client::protocol::text::ClientTextDto;

    let (endpoint, mut socket, sink) = captured_sink().await;
    let router = Arc::new(HandoffRouteProbe::default());
    let connection = BridgeConnection::new().bind_router(router.clone());
    assert!(connection.claim_outbound(&sink).await);
    connection.handshaken.store(true, Ordering::SeqCst);
    connection.turn_running.store(true, Ordering::SeqCst);
    let (generation, source_cancel) = connection.active_turn.begin(Some(41));
    connection
        .dispatch(ClientCommand::PrepareSessionHandoff {
            request_id: "ready".into(),
            target_mode: SessionModeDto::Chat,
        })
        .await;
    assert!(!source_cancel.is_cancelled());
    assert_eq!(
        *router.commands.lock().unwrap(),
        vec![("ready".into(), false)]
    );

    // A summary has its own owner and remains deliverable if the source turn
    // finishes before the read-only model response arrives.
    connection.active_turn.finish(generation);
    connection.turn_running.store(false, Ordering::SeqCst);
    let prepared_sink = router.prepared_sink.lock().unwrap().take().unwrap();
    let units = vec![0xd800, 0x0061, 0xd83d, 0xde80];
    prepared_sink
        .emit(ClientEvent::SessionHandoffPrepared {
            request_id: "ready".into(),
            source_session_id: "11111111-2222-4333-8444-555555555555".into(),
            source_mode: SessionModeDto::Code,
            target_mode: SessionModeDto::Chat,
            cutoff: "cutoff-1".into(),
            summary: ClientTextDto::from_code_units(units.clone()),
        })
        .await;
    assert!(matches!(next_frame(&mut socket).await,
        Frame::Event(ClientEvent::SessionHandoffPrepared { request_id, source_session_id, summary, .. })
            if request_id == "ready" && source_session_id == "11111111-2222-4333-8444-555555555555"
                && summary.code_units == units));

    connection.turn_running.store(true, Ordering::SeqCst);
    let (generation, source_cancel) = connection.active_turn.begin(Some(42));
    connection
        .dispatch(ClientCommand::PrepareSessionHandoff {
            request_id: "cancel".into(),
            target_mode: SessionModeDto::Chat,
        })
        .await;
    connection
        .dispatch(ClientCommand::RetrySessionHandoff {
            request_id: "retry".into(),
        })
        .await;
    connection
        .dispatch(ClientCommand::CancelSessionHandoff {
            request_id: "cancel".into(),
        })
        .await;
    assert!(matches!(next_frame(&mut socket).await,
        Frame::Event(ClientEvent::SessionHandoffFailed { request_id, .. }) if request_id == "cancel"));
    assert!(!source_cancel.is_cancelled());
    assert!(connection.turn_running.load(Ordering::SeqCst));
    assert_eq!(*router.retries.lock().unwrap(), vec!["retry"]);
    assert_eq!(
        *router.commands.lock().unwrap(),
        vec![
            ("ready".into(), false),
            ("cancel".into(), false),
            ("cancel".into(), true)
        ]
    );
    connection.active_turn.finish(generation);
    socket.close(None).await.unwrap();
    endpoint.shutdown().await;
}

#[tokio::test]
async fn idle_coordinator_transitions_remain_visible_without_a_foreground_turn() {
    use lingxi_core::host::OutputStream;
    let (endpoint, mut socket, sink) = captured_sink().await;
    let connection = BridgeConnection::new();
    assert!(connection.claim_outbound(&sink).await);
    connection.handshaken.store(true, Ordering::SeqCst);
    let output = client::adapter::AdapterOutputStream::new(connection.event_sink());
    output
        .emit_coordinator_worker(&lingxi_core::host::team_registry::WorkerInfo {
            agent_id: "background-worker".into(),
            name: "worker".into(),
            agent_type: "explorer".into(),
            status: "completed".into(),
            ..Default::default()
        })
        .await;
    output.emit_coordinator_status(0, Some("team")).await;
    assert!(matches!(next_frame(&mut socket).await,
        Frame::Event(ClientEvent::CoordinatorWorker { worker }) if worker.agent_id == "background-worker" && worker.status == "completed"));
    assert!(matches!(
        next_frame(&mut socket).await,
        Frame::Event(ClientEvent::CoordinatorStatus {
            active_workers: 0,
            ..
        })
    ));
    socket.close(None).await.unwrap();
    endpoint.shutdown().await;
}

struct GateDrainBarrier {
    published: Notify,
    draining: Notify,
    release: Notify,
}

#[async_trait]
impl PermissionRequestSink for GateDrainBarrier {
    async fn emit_request(&self, _: PermissionRequest) {
        self.published.notify_one();
    }
}

#[async_trait]
impl ClientEventSink for GateDrainBarrier {
    async fn emit(&self, event: ClientEvent) {
        if matches!(event, ClientEvent::PermissionRequestResolved { .. }) {
            self.draining.notify_one();
            self.release.notified().await;
        }
    }
}

struct CancelBoundaryDriver {
    entries: mpsc::UnboundedSender<(Utf16JsonProjection, CancellationToken)>,
    seed_returned: Notify,
    question_tx: mpsc::Sender<AskUserQuestionExchange>,
}

#[async_trait]
impl TurnDriver for CancelBoundaryDriver {
    async fn run_turn(&self, _: Utf16JsonProjection) {
        panic!("connection must use cancellation-aware input");
    }

    async fn run_turn_with_images_and_cancel(
        &self,
        text: Utf16JsonProjection,
        _: Vec<ImageRefDto>,
        cancel: CancellationToken,
    ) {
        self.entries.send((text.clone(), cancel.clone())).unwrap();
        if text.string_units("") == Some("seed".encode_utf16().collect()) {
            cancel.cancelled().await;
            self.seed_returned.notify_one();
        } else {
            let (resp_tx, resp_rx) = tokio::sync::oneshot::channel();
            self.question_tx
                .send(AskUserQuestionExchange {
                    lifetime: Default::default(),
                    questions: Vec::new(),
                    timeout_secs: None,
                    resp_tx,
                })
                .await
                .unwrap();
            let _ = resp_rx.await;
        }
    }
}

#[tokio::test]
async fn cancellation_cleanup_fences_successor_question_admission() {
    use lingxi_core::host::PermissionGate;
    let (endpoint, mut socket, sink) = captured_sink().await;
    let connection = BridgeConnection::new();
    // The successor's question must have a live owner; unconnected questions
    // are correctly rejected instead of remaining parked in the broker.
    assert!(connection.claim_outbound(&sink).await);
    connection.handshaken.store(true, Ordering::SeqCst);
    let barrier = Arc::new(GateDrainBarrier {
        published: Notify::new(),
        draining: Notify::new(),
        release: Notify::new(),
    });
    let gate =
        Arc::new(AdapterPermissionGate::new(barrier.clone()).with_event_sink(barrier.clone()));
    let broker = Arc::new(AskUserQuestionBroker::new(connection.event_sink()));
    let (question_tx, question_rx) = mpsc::channel(2);
    let (entries, mut receiver) = mpsc::unbounded_channel();
    let driver = Arc::new(CancelBoundaryDriver {
        entries,
        seed_returned: Notify::new(),
        question_tx,
    });
    let connection = Arc::new(
        connection
            .bind(gate.clone(), driver.clone())
            .bind_ask_user_question(broker.clone(), question_rx),
    );
    connection
        .handle_send_prompt("seed".into(), Vec::new(), Some(1))
        .await;
    receiver.recv().await.unwrap();
    connection
        .handle_send_prompt("successor".into(), Vec::new(), Some(2))
        .await;
    let checking = tokio::spawn(async move {
        gate.check(
            "Write",
            &harness_runtime::headless::Utf16JsonProjection::from_serde_value(
                &serde_json::json!({"file_path":"/tmp/bridge-handoff"}),
            )
            .unwrap(),
        )
        .await
    });
    barrier.published.notified().await;
    let cancelling = connection.clone();
    let cancellation = tokio::spawn(async move { cancelling.cancel_active_turn(Some(1)).await });
    barrier.draining.notified().await;
    driver.seed_returned.notified().await;
    assert!(
        connection.turn_handoff.try_lock().is_err(),
        "cleanup must own the handoff through awaited resolution emission"
    );
    assert_eq!(connection.active_turn.turn_id(), Some(1));
    assert!(
        receiver.try_recv().is_err(),
        "the successor cannot start during its predecessor's cleanup"
    );
    barrier.release.notify_one();
    cancellation.await.unwrap();
    let (text, successor_cancel) = tokio::time::timeout(Duration::from_secs(2), receiver.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        text.string_units(""),
        Some("successor".encode_utf16().collect())
    );
    tokio::time::timeout(Duration::from_secs(2), async {
        while broker.pending_count().await == 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert_eq!(connection.active_turn.turn_id(), Some(2));
    assert!(!successor_cancel.is_cancelled());
    assert_eq!(broker.pending_count().await, 1);
    connection.cancel_active_turn(Some(1)).await;
    assert_eq!(
        broker.pending_count().await,
        1,
        "stale cancel must preserve the successor's live question"
    );
    connection.cancel_active_turn(Some(2)).await;
    let task = connection.active_turn_task.lock().unwrap().take().unwrap();
    tokio::time::timeout(Duration::from_secs(2), task)
        .await
        .unwrap()
        .unwrap();
    checking.await.unwrap();
    socket.close(None).await.unwrap();
    endpoint.shutdown().await;
}

struct FirstTextBarrier {
    inner: Arc<dyn ClientEventSink>,
    entered: Notify,
    release: Notify,
    seen: AtomicBool,
}

#[async_trait]
impl ClientEventSink for FirstTextBarrier {
    async fn emit(&self, event: ClientEvent) {
        if matches!(event, ClientEvent::TextDelta { .. }) && !self.seen.swap(true, Ordering::SeqCst)
        {
            self.entered.notify_one();
            self.release.notified().await;
        }
        self.inner.emit(event).await;
    }
}

struct IdentityRecordingDriver {
    inner: crate::driver::OrchestratorTurnDriver,
    identities: Arc<std::sync::Mutex<Vec<(Option<String>, bool)>>>,
}

#[async_trait]
impl TurnDriver for IdentityRecordingDriver {
    async fn current_session_id(&self) -> Option<String> {
        self.inner.current_session_id().await
    }

    async fn run_turn(&self, prompt: Utf16JsonProjection) {
        self.inner.run_turn(prompt).await;
    }

    async fn run_identified_turn(
        &self,
        prompt: Utf16JsonProjection,
        images: Vec<ImageRefDto>,
        cancel: CancellationToken,
        row_token: Option<String>,
        queued: bool,
    ) {
        self.identities
            .lock()
            .unwrap()
            .push((row_token.clone(), queued));
        self.inner
            .run_identified_turn(prompt, images, cancel, row_token, queued)
            .await;
    }
}

#[tokio::test]
async fn queued_complete_inputs_emit_one_correlated_start_before_output() {
    use client::adapter::AdapterOutputStream;
    use orchestrator::test_support::{
        content_block_start_text, content_block_stop, message_delta_stop, message_start,
        message_stop, noop_hook_executor, text_delta, MockApiClient, MockStreamingApiClient,
        NoOpPermissionGate, StaticMemoryProvider,
    };
    use orchestrator::{scripted, ConversationOrchestrator, OrchestratorConfig};
    for (attachments, turn_id) in [
        (images(), None),
        (Vec::new(), Some(22)),
        (images(), Some(23)),
    ] {
        let connection = BridgeConnection::new();
        let barrier = Arc::new(FirstTextBarrier {
            inner: connection.event_sink(),
            entered: Notify::new(),
            release: Notify::new(),
            seen: AtomicBool::new(false),
        });
        let output = AdapterOutputStream::new(barrier.clone());
        let streaming = Arc::new(MockStreamingApiClient::with_turns(vec![
            scripted![
                message_start("first", "test-model"),
                content_block_start_text(0),
                text_delta(0, "seed output"),
                content_block_stop(0),
                message_delta_stop("end_turn"),
                message_stop()
            ],
            scripted![
                message_start("second", "test-model"),
                content_block_start_text(0),
                text_delta(0, "queued output"),
                content_block_stop(0),
                message_delta_stop("end_turn"),
                message_stop()
            ],
        ]));
        let orchestrator =
            ConversationOrchestrator::into_shared(ConversationOrchestrator::new_with_streaming(
                OrchestratorConfig::default(),
                Arc::new(MockApiClient::new(Vec::new())),
                streaming.clone(),
                Arc::new(tool_api::registry::ToolRegistry::new()),
                noop_hook_executor(),
                Arc::new(NoOpPermissionGate),
                Arc::new(output.clone()),
                Arc::new(StaticMemoryProvider::empty()),
                "/tmp".into(),
            ));
        let identities = Arc::new(std::sync::Mutex::new(Vec::new()));
        let driver = Arc::new(IdentityRecordingDriver {
            inner: crate::driver::OrchestratorTurnDriver::new(orchestrator)
                .with_message_output(output),
            identities: identities.clone(),
        });
        let gate = Arc::new(AdapterPermissionGate::new(connection.permission_sink()));
        let connection = connection.bind(gate, driver);
        let (endpoint, mut socket, sink) = captured_sink().await;
        assert!(connection.claim_outbound(&sink).await);
        connection.handshaken.store(true, Ordering::SeqCst);
        connection
            .handle_send_prompt("seed".into(), Vec::new(), Some(1))
            .await;
        tokio::time::timeout(Duration::from_secs(2), barrier.entered.notified())
            .await
            .unwrap();
        connection
            .handle_send_prompt("queued complete input".into(), attachments.clone(), turn_id)
            .await;
        barrier.release.notify_one();
        let task = connection.active_turn_task.lock().unwrap().take().unwrap();
        tokio::time::timeout(Duration::from_secs(2), task)
            .await
            .unwrap()
            .unwrap();
        let mut events = Vec::new();
        while events
            .iter()
            .filter(|event| matches!(event, ClientEvent::TurnEnded { .. }))
            .count()
            < 2
        {
            if let Frame::Event(event) = next_frame(&mut socket).await {
                events.push(event);
            }
        }
        let starts = events
            .iter()
            .enumerate()
            .filter_map(|(index, event)| match event {
                ClientEvent::TurnStarted { turn_id } => Some((index, *turn_id)),
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(
            starts.len(),
            2,
            "the seed and queued input must each announce once: {events:?}"
        );
        assert_eq!(starts[0].1, Some(1));
        assert_eq!(starts[1].1, turn_id);
        let seed_output = events
            .iter()
            .position(
                |event| matches!(event, ClientEvent::TextDelta { text } if text.display() == "seed output"),
            )
            .unwrap();
        let queued_output = events
            .iter()
            .position(
                |event| matches!(event, ClientEvent::TextDelta { text } if text.display() == "queued output"),
            )
            .unwrap();
        let ends = events
            .iter()
            .enumerate()
            .filter_map(|(index, event)| {
                matches!(event, ClientEvent::TurnEnded { .. }).then_some(index)
            })
            .collect::<Vec<_>>();
        assert_eq!(ends.len(), 2, "each turn has exactly one terminal");
        assert!(starts[0].0 < seed_output && seed_output < ends[0]);
        assert!(ends[0] < starts[1].0 && starts[1].0 < queued_output && queued_output < ends[1]);
        assert_eq!(
            *identities.lock().unwrap(),
            vec![
                (Some("client-turn:1".into()), false),
                (turn_id.map(|id| format!("client-turn:{id}")), true),
            ],
            "queued prompt identity stays attached to its own turn"
        );
        let calls = streaming.captured_calls().await;
        assert_eq!(calls.len(), 2);
        let attached = calls[1]
            .messages
            .iter()
            .flat_map(|message| match message {
                lingxi_core::types::ConversationMessage::User { content, .. } => content.clone(),
                _ => Vec::new(),
            })
            .filter(|block| matches!(block, lingxi_core::types::ContentBlock::Image { .. }))
            .count();
        assert_eq!(attached, attachments.len());
        connection.close_connection(Some(&sink)).await;
        drop(socket);
        endpoint.shutdown().await;
    }
}

struct ReplacementRouter {
    calls: AtomicUsize,
    slash_registry: command_api::registry::CommandRegistry,
}

impl Default for ReplacementRouter {
    fn default() -> Self {
        let mut slash_registry = command_api::registry::CommandRegistry::new();
        let mut clear = command_api::model::SlashCommand::default();
        clear.name = "clear".into();
        clear.source = command_api::model::CommandSource::Builtin;
        clear.aliases = vec!["reset".into(), "new".into()];
        slash_registry.register_command(clear);
        Self {
            calls: AtomicUsize::new(0),
            slash_registry,
        }
    }
}

#[async_trait]
impl CommandRouter for ReplacementRouter {
    async fn route(&self, _: ClientCommand, _: Arc<dyn ClientEventSink>) {
        self.calls.fetch_add(1, Ordering::SeqCst);
        std::future::pending::<()>().await;
    }
    async fn dispatch_slash(
        &self,
        _: Utf16JsonProjection,
        _cancellation: tokio_util::sync::CancellationToken,
    ) -> Option<crate::router::SlashDispatchOutcome> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        std::future::pending().await
    }

    async fn requires_idle_turn_for_slash(&self, raw: &Utf16JsonProjection) -> bool {
        crate::router::requires_idle_turn_for_slash(&self.slash_registry, raw)
    }
}

struct IdleTurnDriver;

#[async_trait]
impl TurnDriver for IdleTurnDriver {
    async fn run_turn(&self, _: Utf16JsonProjection) {}
}

struct WaitingQuestionDriver {
    question_tx: mpsc::Sender<AskUserQuestionExchange>,
    stopped_loop: AtomicUsize,
}

#[async_trait]
impl TurnDriver for WaitingQuestionDriver {
    async fn run_turn(&self, _: Utf16JsonProjection) {
        let (resp_tx, resp_rx) = tokio::sync::oneshot::channel();
        self.question_tx
            .send(AskUserQuestionExchange {
                lifetime: Default::default(),
                questions: Vec::new(),
                timeout_secs: None,
                resp_tx,
            })
            .await
            .unwrap();
        let _ = resp_rx.await;
    }
    async fn stop_dynamic_loop(&self) {
        self.stopped_loop.fetch_add(1, Ordering::SeqCst);
    }
}

async fn send_request<P: serde::Serialize>(socket: &mut Socket, id: u64, method: &str, params: P) {
    let params = serialize_source(&params).expect("test request params serialize as source JSON");
    socket
        .send(Message::Text(
            serde_json::to_string(&Frame::Request(BridgeRequest {
                trace_context: None,
                id,
                method: method.into(),
                params,
            }))
            .unwrap(),
        ))
        .await
        .unwrap();
}

#[tokio::test]
async fn composer_priority_now_releases_a_parked_question_without_closing_the_successor() {
    let connection = BridgeConnection::new();
    let broker = Arc::new(AskUserQuestionBroker::new(connection.event_sink()));
    let (question_tx, question_rx) = mpsc::channel(2);
    let driver = Arc::new(WaitingQuestionDriver {
        question_tx,
        stopped_loop: AtomicUsize::new(0),
    });
    let gate = Arc::new(AdapterPermissionGate::new(connection.permission_sink()));
    let connection = connection
        .bind(gate, driver)
        .bind_ask_user_question(broker.clone(), question_rx);
    let (endpoint, mut socket, sink) = captured_sink().await;
    assert!(connection.claim_outbound(&sink).await);
    connection.handshaken.store(true, Ordering::SeqCst);
    connection
        .handle_send_prompt("park".into(), vec![], Some(1))
        .await;
    assert!(matches!(
        next_frame(&mut socket).await,
        Frame::Event(ClientEvent::TurnStarted { turn_id: Some(1) })
    ));
    assert!(matches!(
        next_frame(&mut socket).await,
        Frame::Event(ClientEvent::AskUserQuestion { .. })
    ));
    connection.on_frame(Frame::Request(BridgeRequest {
        id: 202, method: "send_prompt".into(), trace_context: None,
        params: serialize_source(&serde_json::json!({
            "type": "send_prompt", "turn_id": 2, "text": "urgent", "images": [], "queue_priority": "now"
        })).unwrap(),
    }), sink).await;
    tokio::time::timeout(Duration::from_secs(2), async {
        while connection.active_turn.turn_id() != Some(2) || broker.pending_count().await != 1 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("Now must unblock the old question and allow a new one");
    connection.cancel_active_turn(Some(1)).await;
    assert_eq!(broker.pending_count().await, 1);
    connection.cancel_active_turn(Some(2)).await;
    assert_eq!(broker.pending_count().await, 0);
    connection.close_connection(None).await;
    endpoint.shutdown().await;
}

#[tokio::test]
async fn active_session_replacement_rejects_before_router_and_socket_close_drains_question() {
    let connection = BridgeConnection::new();
    let broker = Arc::new(AskUserQuestionBroker::new(connection.event_sink()));
    let (question_tx, question_rx) = mpsc::channel(2);
    let driver = Arc::new(WaitingQuestionDriver {
        question_tx,
        stopped_loop: AtomicUsize::new(0),
    });
    let gate = Arc::new(AdapterPermissionGate::new(connection.permission_sink()));
    let router = Arc::new(ReplacementRouter::default());
    let connection = Arc::new(
        connection
            .bind(gate, driver.clone())
            .bind_ask_user_question(broker.clone(), question_rx)
            .bind_router(router.clone()),
    );
    let endpoint = bridge::McpEndpoint::start_on_ephemeral_port_with_pump(connection.clone())
        .await
        .unwrap();
    endpoint.set_auth_token("connection-regression-token".into());
    let mut socket = connect_authenticated(&endpoint).await;
    send_request(&mut socket, 1, "hello", hello()).await;
    assert!(matches!(
        next_frame(&mut socket).await,
        Frame::Response(BridgeResponse { error: None, .. })
    ));
    send_request(
        &mut socket,
        2,
        "send_prompt",
        ClientCommand::SendPrompt {
            text: "ask".into(),
            prompt_mode: None,
            images: Vec::new(),
            turn_id: Some(1),
            visualization_context: None,
        },
    )
    .await;
    assert!(matches!(
        next_frame(&mut socket).await,
        Frame::Event(ClientEvent::TurnStarted { turn_id: Some(1) })
    ));
    assert!(matches!(
        next_frame(&mut socket).await,
        Frame::Event(ClientEvent::AskUserQuestion { .. })
    ));
    let commands = [
        ClientCommand::ClearSession,
        ClientCommand::NewSession {
            cwd: None,
            model: None,
            mode: client::protocol::listings::SessionModeDto::Code,
        },
        ClientCommand::ResumeSession {
            session_id: uuid::Uuid::new_v4().to_string(),
            cwd: None,
            expected_mode: client::protocol::listings::SessionModeDto::Code,
        },
        ClientCommand::RunSlashCommand {
            raw: "/clear".into(),
            images: Vec::new(),
            turn_id: Some(11),
        },
        ClientCommand::RunSlashCommand {
            raw: "/new title".into(),
            images: Vec::new(),
            turn_id: Some(12),
        },
        ClientCommand::RunSlashCommand {
            raw: "/reset".into(),
            images: Vec::new(),
            turn_id: Some(13),
        },
    ];
    for (index, command) in commands.into_iter().enumerate() {
        send_request(&mut socket, index as u64 + 3, "command", command).await;
        assert!(matches!(
            next_frame(&mut socket).await,
            Frame::Event(ClientEvent::Error {
                kind: ErrorKindDto::Protocol,
                ..
            }) | Frame::Event(ClientEvent::SlashCommandResult { is_error: true, .. })
        ));
        assert_eq!(broker.pending_count().await, 1);
    }
    assert_eq!(router.calls.load(Ordering::SeqCst), 0);
    assert_eq!(
        driver.stopped_loop.load(Ordering::SeqCst),
        0,
        "rejected replacements must preserve the current loop"
    );
    socket.close(None).await.unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        while connection.handshaken.load(Ordering::SeqCst) || broker.pending_count().await != 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("socket close must reach abort/drain after rejected controls");
    let mut reconnected = connect_authenticated(&endpoint).await;
    send_request(&mut reconnected, 100, "hello", hello()).await;
    assert!(matches!(
        next_frame(&mut reconnected).await,
        Frame::Response(BridgeResponse { error: None, .. })
    ));
    reconnected.close(None).await.unwrap();
    endpoint.shutdown().await;
}

#[tokio::test]
async fn session_replacement_waits_for_settled_turn_handoff() {
    use std::{future::Future, task::Poll};
    for command in [
        ClientCommand::ClearSession,
        ClientCommand::NewSession {
            cwd: None,
            model: None,
            mode: client::protocol::listings::SessionModeDto::Code,
        },
        ClientCommand::ResumeSession {
            session_id: uuid::Uuid::new_v4().to_string(),
            cwd: None,
            expected_mode: client::protocol::listings::SessionModeDto::Code,
        },
        ClientCommand::RunSlashCommand {
            raw: "/reset".into(),
            images: Vec::new(),
            turn_id: None,
        },
    ] {
        let router = Arc::new(ReplacementRouter::default());
        let mut connection = BridgeConnection::new().bind_router(router.clone());
        // A raw slash command is rejected before dispatch only on a connection
        // with the session driver's command path bound.
        connection.driver = Some(Arc::new(IdleTurnDriver));
        let is_slash = matches!(&command, ClientCommand::RunSlashCommand { .. });
        let mut captured = if is_slash {
            Some(captured_sink().await)
        } else {
            None
        };
        if let Some((_, _, sink)) = captured.as_ref() {
            assert!(connection.claim_outbound(sink).await);
        }
        let handoff = connection.turn_handoff.lock().await;
        // Drain ownership is temporarily false while queued work is inspected.
        connection.turn_running.store(false, Ordering::SeqCst);
        let mut dispatch = Box::pin(connection.dispatch(command));
        std::future::poll_fn(|cx| {
            assert!(dispatch.as_mut().poll(cx).is_pending());
            Poll::Ready(())
        })
        .await;
        connection.turn_running.store(true, Ordering::SeqCst);
        drop(handoff);
        tokio::time::timeout(Duration::from_secs(2), dispatch)
            .await
            .unwrap();
        assert_eq!(router.calls.load(Ordering::SeqCst), 0);
        assert!(
            connection.queue.is_empty().await,
            "busy session transitions must be refused, not queued"
        );
        if let Some((endpoint, mut socket, _)) = captured.take() {
            match next_frame(&mut socket).await {
                Frame::Event(ClientEvent::SlashCommandResult {
                    turn_id: None,
                    is_error: true,
                    display,
                }) => assert_eq!(
                    display.code_units,
                    "this command requires an idle session"
                        .encode_utf16()
                        .collect::<Vec<_>>()
                ),
                frame => {
                    panic!("busy slash transition must report an idle-session error, got {frame:?}")
                }
            }
            socket.close(None).await.unwrap();
            endpoint.shutdown().await;
        }
    }
}

struct CorrelatedSnapshotRouter {
    calls: AtomicUsize,
}

fn snapshot_events() -> Vec<ClientEvent> {
    vec![
        ClientEvent::SessionAgentList {
            session_id: "snapshot-session".into(),
            agents: Vec::new(),
        },
        ClientEvent::CoordinatorWorker {
            worker: client::protocol::listings::CoordinatorWorkerDto {
                agent_id: "live-worker".into(),
                name: "live".into(),
                agent_type: "explorer".into(),
                status: "idle".into(),
            },
        },
        ClientEvent::CoordinatorStatus {
            active_workers: 1,
            team: Some("snapshot-team".into()),
        },
    ]
}

#[async_trait]
impl CommandRouter for CorrelatedSnapshotRouter {
    async fn route(&self, command: ClientCommand, sink: Arc<dyn ClientEventSink>) {
        assert!(matches!(command, ClientCommand::ListSessionAgents));
        sink.emit(snapshot_events().remove(0)).await;
    }
    async fn runtime_snapshot(&self) -> Result<Vec<ClientEvent>, String> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Ok(snapshot_events())
    }
}

#[tokio::test]
async fn runtime_snapshot_requires_hello_and_replies_as_one_correlated_frame() {
    let router = Arc::new(CorrelatedSnapshotRouter {
        calls: AtomicUsize::new(0),
    });
    let connection = Arc::new(BridgeConnection::new().bind_router(router.clone()));
    let endpoint = bridge::McpEndpoint::start_on_ephemeral_port_with_pump(connection)
        .await
        .unwrap();
    endpoint.set_auth_token("connection-regression-token".into());
    let mut socket = connect_authenticated(&endpoint).await;
    let params = serde_json::json!({"type":"list_session_agents"});
    send_request(&mut socket, 41, "desktop_runtime_snapshot", params.clone()).await;
    assert!(matches!(
        next_frame(&mut socket).await,
        Frame::Response(BridgeResponse {
            id: 41,
            error: Some(_),
            ..
        })
    ));
    assert_eq!(router.calls.load(Ordering::SeqCst), 0);
    send_request(&mut socket, 42, "hello", hello()).await;
    assert!(matches!(
        next_frame(&mut socket).await,
        Frame::Response(BridgeResponse {
            id: 42,
            error: None,
            ..
        })
    ));
    send_request(&mut socket, 43, "desktop_runtime_snapshot", params).await;
    let Frame::Response(BridgeResponse {
        id: 43,
        result: Some(result),
        error: None,
    }) = next_frame(&mut socket).await
    else {
        panic!("snapshot must be one correlated response, never incremental push frames");
    };
    #[derive(serde::Deserialize)]
    struct SnapshotResult {
        events: Vec<ClientEvent>,
    }
    let result_json = result.to_json_string().unwrap();
    let events = serde_json::from_str::<SnapshotResult>(&result_json)
        .unwrap()
        .events;
    assert_eq!(events, snapshot_events());
    assert_eq!(router.calls.load(Ordering::SeqCst), 1);
    send_request(
        &mut socket,
        44,
        "desktop_runtime_snapshot",
        serde_json::json!({"type":"clear_session"}),
    )
    .await;
    assert!(matches!(
        next_frame(&mut socket).await,
        Frame::Response(BridgeResponse {
            id: 44,
            error: Some(_),
            ..
        })
    ));
    assert_eq!(router.calls.load(Ordering::SeqCst), 1);
    // Ordinary public roster commands retain their existing event semantics.
    send_request(
        &mut socket,
        45,
        "list_session_agents",
        serde_json::json!({"type":"list_session_agents"}),
    )
    .await;
    assert!(matches!(
        next_frame(&mut socket).await,
        Frame::Event(ClientEvent::SessionAgentList { .. })
    ));
    socket.close(None).await.unwrap();
    endpoint.shutdown().await;
}

struct BarrierSnapshotRouter {
    entered: Notify,
    release: Notify,
}

#[async_trait]
impl CommandRouter for BarrierSnapshotRouter {
    async fn route(&self, _: ClientCommand, _: Arc<dyn ClientEventSink>) {
        unreachable!()
    }
    async fn runtime_snapshot(&self) -> Result<Vec<ClientEvent>, String> {
        let events = snapshot_events();
        self.entered.notify_one();
        self.release.notified().await;
        Ok(events)
    }
}

#[tokio::test]
async fn runtime_snapshot_read_fences_live_worker_delivery_until_after_reply() {
    use std::{future::Future, task::Poll};
    let router = Arc::new(BarrierSnapshotRouter {
        entered: Notify::new(),
        release: Notify::new(),
    });
    let connection = Arc::new(BridgeConnection::new().bind_router(router.clone()));
    let endpoint = bridge::McpEndpoint::start_on_ephemeral_port_with_pump(connection.clone())
        .await
        .unwrap();
    endpoint.set_auth_token("connection-regression-token".into());
    let mut socket = connect_authenticated(&endpoint).await;
    send_request(&mut socket, 1, "hello", hello()).await;
    assert!(matches!(
        next_frame(&mut socket).await,
        Frame::Response(BridgeResponse { error: None, .. })
    ));
    connection.active_turn.begin(Some(99));
    send_request(
        &mut socket,
        2,
        "desktop_runtime_snapshot",
        serde_json::json!({"type":"list_session_agents"}),
    )
    .await;
    tokio::time::timeout(Duration::from_secs(2), router.entered.notified())
        .await
        .unwrap();
    let output = connection.event_sink();
    let live = ClientEvent::CoordinatorStatus {
        active_workers: 0,
        team: Some("snapshot-team".into()),
    };
    let mut delivery = Box::pin(output.emit(live.clone()));
    std::future::poll_fn(|cx| {
        assert!(
            delivery.as_mut().poll(cx).is_pending(),
            "a live completion must wait for the captured snapshot reply"
        );
        Poll::Ready(())
    })
    .await;
    router.release.notify_one();
    assert!(matches!(
        next_frame(&mut socket).await,
        Frame::Response(BridgeResponse {
            id: 2,
            error: None,
            ..
        })
    ));
    tokio::time::timeout(Duration::from_secs(2), delivery)
        .await
        .expect("snapshot must release delivery fence");
    assert!(matches!(next_frame(&mut socket).await, Frame::Event(event) if event == live));
    socket.close(None).await.unwrap();
    endpoint.shutdown().await;
}
