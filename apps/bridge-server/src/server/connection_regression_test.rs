//! Regression coverage for reconnect fencing and complete queued input.
use super::*;
use crate::cron_host::HostCronFirer;
use cron::CronJobFirer;
use futures_util::{SinkExt, StreamExt};
use std::time::Duration;
use tokio::sync::{mpsc, Notify};
use tokio_tungstenite::tungstenite::{handshake::client::generate_key, Message};

pub(super) type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

struct CaptureSink(mpsc::UnboundedSender<FrameSink>);
#[async_trait]
impl FramePump for CaptureSink {
    async fn on_frame(&self, _: Frame, out: FrameSink) {
        let _ = self.0.send(out);
    }
    async fn on_close(&self) {}
}

/// Obtain a real SDK FrameSink without manufacturing its private channel.
pub(super) async fn captured_sink() -> (bridge::McpEndpoint, Socket, FrameSink) {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let endpoint =
        bridge::McpEndpoint::start_on_ephemeral_port_with_pump(Arc::new(CaptureSink(tx)))
            .await
            .unwrap();
    endpoint.set_auth_token("connection-regression-token".into());
    let mut socket = connect_authenticated(&endpoint).await;
    let frame = Frame::Request(BridgeRequest {
        trace_context: None,
        id: 0,
        method: "capture".into(),
        params: Utf16JsonProjection::parse("{}").expect("empty request params are valid JSON"),
    });
    socket
        .send(Message::Text(serde_json::to_string(&frame).unwrap()))
        .await
        .unwrap();
    let sink = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .unwrap()
        .unwrap();
    (endpoint, socket, sink)
}

pub(super) async fn connect_authenticated(endpoint: &bridge::McpEndpoint) -> Socket {
    let port = endpoint.port();
    let request = http::Request::builder()
        .method("GET")
        .uri(format!("ws://127.0.0.1:{port}/mcp"))
        .header("host", format!("127.0.0.1:{port}"))
        .header("connection", "upgrade")
        .header("upgrade", "websocket")
        .header("sec-websocket-version", "13")
        .header("sec-websocket-key", generate_key())
        .header(bridge::AUTH_HEADER_NAME, "connection-regression-token")
        .body(())
        .unwrap();
    let (socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
    socket
}

pub(super) async fn next_frame(socket: &mut Socket) -> Frame {
    loop {
        let message = tokio::time::timeout(Duration::from_secs(2), socket.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        if let Message::Text(text) = message {
            return serde_json::from_str(&text).unwrap();
        }
    }
}

pub(super) fn hello() -> ClientHello {
    ClientHello {
        protocol_version: BRIDGE_PROTOCOL_VERSION.into(),
        client_name: "connection-regression".into(),
        capabilities: Capabilities::default(),
    }
}

struct BlockingDrop {
    entered: Arc<Notify>,
    release: std::sync::mpsc::Receiver<()>,
}
impl Drop for BlockingDrop {
    fn drop(&mut self) {
        self.entered.notify_one();
        self.release.recv_timeout(Duration::from_secs(5)).unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reconnect_cannot_claim_until_old_cleanup_has_finished() {
    let (first_endpoint, mut first_socket, first_sink) = captured_sink().await;
    let (second_endpoint, second_socket, second_sink) = captured_sink().await;
    let connection = BridgeConnection::new();
    let broker = Arc::new(AskUserQuestionBroker::new(connection.event_sink()));
    let (question_tx, question_rx) = mpsc::channel(1);
    let connection = Arc::new(connection.bind_ask_user_question(broker.clone(), question_rx));
    assert!(connection.claim_outbound(&first_sink).await);
    connection.handshaken.store(true, Ordering::SeqCst);
    connection.active_turn.begin(Some(1));
    let (response_tx, response_rx) = tokio::sync::oneshot::channel();
    question_tx
        .send(AskUserQuestionExchange {
            lifetime: Default::default(),
            questions: Vec::new(),
            timeout_secs: None,
            resp_tx: response_tx,
        })
        .await
        .unwrap();
    assert!(matches!(
        next_frame(&mut first_socket).await,
        Frame::Event(ClientEvent::AskUserQuestion { .. })
    ));
    connection.turn_running.store(true, Ordering::SeqCst);
    connection
        .queue
        .enqueue(prompt_command("old input".into()))
        .await;

    let ready = Arc::new(Notify::new());
    let dropping = Arc::new(Notify::new());
    let (release, receiver) = std::sync::mpsc::channel();
    let task_ready = ready.clone();
    let task_dropping = dropping.clone();
    let task = tokio::spawn(async move {
        let _guard = BlockingDrop {
            entered: task_dropping,
            release: receiver,
        };
        task_ready.notify_one();
        std::future::pending::<()>().await;
    });
    *connection.active_turn_task.lock().unwrap() = Some(task);
    ready.notified().await;
    let old = connection.clone();
    let closing_sink = first_sink.clone();
    let closing = tokio::spawn(async move { old.close_connection(Some(&closing_sink)).await });
    dropping.notified().await;

    let claiming = connection.clone();
    let sink = second_sink.clone();
    let (entered, waiting) = tokio::sync::oneshot::channel();
    let mut claim = tokio::spawn(async move {
        let _ = entered.send(());
        claiming.claim_outbound(&sink).await
    });
    waiting.await.unwrap();
    let blocked = tokio::time::timeout(Duration::from_millis(30), &mut claim)
        .await
        .is_err();
    // Always release the Drop barrier, including when the regression fails.
    release.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(2), closing)
        .await
        .unwrap()
        .unwrap();
    assert!(
        response_rx.await.is_err(),
        "close must drain the published question"
    );
    assert_eq!(broker.pending_count().await, 0);
    assert!(
        blocked,
        "new input must not be admitted during old abort/join"
    );
    assert!(claim.await.unwrap());
    assert!(connection.queue.is_empty().await);
    connection
        .queue
        .enqueue(prompt_command("new input".into()))
        .await;
    connection.handshaken.store(true, Ordering::SeqCst);
    connection
        .on_transport_disconnected(first_sink.clone())
        .await;
    assert!(
        connection.handshaken.load(Ordering::SeqCst),
        "a stale peer disconnect cannot close the new interaction owner"
    );
    connection.close_connection(Some(&first_sink)).await;
    assert_eq!(
        connection.queue.len().await,
        1,
        "a stale peer close has no effect on the new queue"
    );
    connection.close_connection(Some(&second_sink)).await;
    drop(first_socket);
    drop(second_socket);
    first_endpoint.shutdown().await;
    second_endpoint.shutdown().await;
}

struct ObservedSink {
    inner: Arc<dyn ClientEventSink>,
    emitted: Arc<Notify>,
}
#[async_trait]
impl ClientEventSink for ObservedSink {
    async fn emit(&self, event: ClientEvent) {
        self.inner.emit(event).await;
        self.emitted.notify_one();
    }
}

const CRON_TEST_SESSION: &str = "11111111-2222-4333-8444-555555555555";
const CRON_TEST_PATH: &str = "/project/11111111-2222-4333-8444-555555555555.jsonl";
const CRON_TEST_SCOPE: &str = "/project-a";

fn automation_request(id: &str) -> cron::automation::AutomationRunRequest {
    cron::automation::AutomationRunRequest {
        run_id: id.into(),
        claim_generation: 1,
        task: serde_json::from_value(serde_json::json!({
            "id":"d00000001", "cron":"* * * * *", "prompt":"scheduled prompt", "createdAt":0,
            "automation": { "version":2, "status":"active", "model":"openai/test",
                "reasoning":{"type":"automatic"}, "runMode":"new_session",
                "sessionMode":"code", "sessionScopeKey":CRON_TEST_SCOPE,
                "notificationPolicy":"none", "runs":[] }
        }))
        .unwrap(),
    }
}

#[tokio::test]
async fn cron_request_survives_pre_hello_and_reconnect_without_duplicate_live_delivery() {
    let connection = BridgeConnection::new();
    let emitted = Arc::new(Notify::new());
    let temp = tempfile::tempdir().unwrap();
    let firer = Arc::new(HostCronFirer::new(
        Arc::new(ObservedSink {
            inner: connection.event_sink(),
            emitted: emitted.clone(),
        }),
        temp.path().into(),
        connection.cron_requests_handle(),
    ));
    let request = automation_request("pending-occurrence");
    let wire_id = crate::cron_host::transport_run_id(&request);
    let running = firer.clone();
    let job = tokio::spawn(async move { running.fire_automation(&request).await });
    emitted.notified().await; // the real firer emitted before any client attached

    let (first_endpoint, mut first_socket, first_sink) = captured_sink().await;
    assert!(connection.claim_outbound(&first_sink).await);
    connection.handle_hello(1, hello()).await;
    assert!(matches!(
        next_frame(&mut first_socket).await,
        Frame::Response(_)
    ));
    assert!(matches!(next_frame(&mut first_socket).await,
        Frame::Event(ClientEvent::CronRunRequested { run_id, .. }) if run_id == wire_id));
    connection.handle_hello(2, hello()).await;
    assert!(matches!(
        next_frame(&mut first_socket).await,
        Frame::Response(_)
    ));
    assert!(
        tokio::time::timeout(Duration::from_millis(30), first_socket.next())
            .await
            .is_err(),
        "a repeated hello must not duplicate an already delivered request"
    );

    connection.close_connection(Some(&first_sink)).await;
    let (second_endpoint, mut second_socket, second_sink) = captured_sink().await;
    assert!(connection.claim_outbound(&second_sink).await);
    connection.handle_hello(3, hello()).await;
    assert!(matches!(
        next_frame(&mut second_socket).await,
        Frame::Response(_)
    ));
    assert!(matches!(next_frame(&mut second_socket).await,
        Frame::Event(ClientEvent::CronRunRequested { run_id, .. }) if run_id == wire_id));
    firer
        .complete(
            &wire_id,
            Some("execution-session".into()),
            Some("done".into()),
            None,
        )
        .await;
    assert_eq!(job.await.unwrap().unwrap().summary, "done");
    connection.close_connection(Some(&second_sink)).await;
    assert!(connection.claim_outbound(&second_sink).await);
    connection.handle_hello(4, hello()).await;
    assert!(matches!(
        next_frame(&mut second_socket).await,
        Frame::Response(_)
    ));
    assert!(
        tokio::time::timeout(Duration::from_millis(30), second_socket.next())
            .await
            .is_err(),
        "completed requests must never replay"
    );
    connection.close_connection(Some(&second_sink)).await;
    drop(first_socket);
    drop(second_socket);
    first_endpoint.shutdown().await;
    second_endpoint.shutdown().await;
}

#[tokio::test]
async fn cancelled_cron_request_is_removed_from_the_replay_buffer() {
    let connection = BridgeConnection::new();
    let emitted = Arc::new(Notify::new());
    let temp = tempfile::tempdir().unwrap();
    let firer = Arc::new(HostCronFirer::new(
        Arc::new(ObservedSink {
            inner: connection.event_sink(),
            emitted: emitted.clone(),
        }),
        temp.path().into(),
        connection.cron_requests_handle(),
    ));
    let request = automation_request("cancelled-occurrence");
    let running = firer.clone();
    let job = tokio::spawn(async move { running.fire_automation(&request).await });
    emitted.notified().await;
    firer.cancel_run("cancelled-occurrence").await.unwrap();
    assert!(job.await.unwrap().is_err());
    let mut replayed = Vec::new();
    connection
        .cron_requests
        .replay(|event| {
            replayed.push(event);
            true
        })
        .await;
    assert!(replayed.is_empty());
}

struct InputDriver {
    entries: mpsc::UnboundedSender<(Utf16JsonProjection, Vec<ImageRefDto>, CancellationToken)>,
    release_seed: Notify,
}
#[async_trait]
impl TurnDriver for InputDriver {
    async fn run_turn(&self, _: Utf16JsonProjection) {
        panic!("metadata input must keep its complete entrypoint");
    }
    async fn run_turn_with_images_and_cancel(
        &self,
        text: Utf16JsonProjection,
        images: Vec<ImageRefDto>,
        cancel: CancellationToken,
    ) {
        self.entries
            .send((text.clone(), images, cancel.clone()))
            .unwrap();
        if text.string_units("") == Some("seed".encode_utf16().collect()) {
            self.release_seed.notified().await;
        } else {
            cancel.cancelled().await;
        }
    }
}

fn input_connection() -> (
    BridgeConnection,
    Arc<InputDriver>,
    mpsc::UnboundedReceiver<(Utf16JsonProjection, Vec<ImageRefDto>, CancellationToken)>,
) {
    let (entries, receiver) = mpsc::unbounded_channel();
    let driver = Arc::new(InputDriver {
        entries,
        release_seed: Notify::new(),
    });
    let mut connection = BridgeConnection::new();
    connection.driver = Some(driver.clone());
    (connection, driver, receiver)
}
async fn input_started(
    receiver: &mut mpsc::UnboundedReceiver<(
        Utf16JsonProjection,
        Vec<ImageRefDto>,
        CancellationToken,
    )>,
) -> (Utf16JsonProjection, Vec<ImageRefDto>, CancellationToken) {
    tokio::time::timeout(Duration::from_secs(2), receiver.recv())
        .await
        .unwrap()
        .unwrap()
}
async fn join_turn(connection: &BridgeConnection) {
    let task = connection.active_turn_task.lock().unwrap().take().unwrap();
    tokio::time::timeout(Duration::from_secs(2), task)
        .await
        .unwrap()
        .unwrap();
}
pub(super) fn images() -> Vec<ImageRefDto> {
    vec![ImageRefDto {
        media_type: "image/png".into(),
        base64: "aW1hZ2U=".into(),
    }]
}

fn composer_request(id: u64, priority: &str) -> Frame {
    Frame::Request(BridgeRequest {
        trace_context: None,
        id: id + 100,
        method: "send_prompt".into(),
        params: serialize_source(&serde_json::json!({
            "type":"send_prompt", "turn_id":id, "text":"same phrase", "images":[],
            "queue_priority": priority,
        }))
        .unwrap(),
    })
}

#[tokio::test]
async fn composer_priority_next_is_claimed_once_and_preserves_later_and_withdrawal() {
    use orchestrator::prompt::mid_turn_input::MidTurnInputSource;
    let (_endpoint, mut socket, sink) = captured_sink().await;
    let (connection, driver, mut entries) = input_connection();
    connection.handshaken.store(true, Ordering::SeqCst);
    connection
        .handle_send_prompt("seed".into(), vec![], Some(1))
        .await;
    let (_, _, seed_cancel) = input_started(&mut entries).await;
    for (id, priority) in [(2, "later"), (3, "next"), (4, "next"), (5, "next")] {
        connection
            .on_frame(composer_request(id, priority), sink.clone())
            .await;
    }
    assert!(connection.remove_queued_prompt(4).await);
    let adapter = crate::driver::MsgQueueMidTurnInput::new(connection.queue_handle())
        .with_claims(connection.mid_turn_claims());
    let batch = adapter.take_mid_turn_batch().await.unwrap().unwrap();
    assert_eq!(batch.len(), 2);
    assert!(
        !connection.remove_queued_prompt(3).await,
        "a claimed message cannot be edited"
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(20), socket.next())
            .await
            .is_err(),
        "dequeue alone is not a delivery receipt"
    );
    adapter.input_consumed(&batch).await.unwrap();
    assert!(adapter.take_mid_turn_batch().await.unwrap().is_none());
    for id in [3, 5] {
        let Frame::Response(receipt) = next_frame(&mut socket).await else {
            panic!("expected receipt")
        };
        assert_eq!(receipt.id, id + 100);
        assert!(receipt.result.unwrap().semantically_eq(
            &serialize_source(&serde_json::json!({"incorporated_turn_id": id})).unwrap()
        ));
        assert!(!connection.remove_queued_prompt(id).await);
        connection.cancel_active_turn(Some(id)).await;
    }
    assert!(!seed_cancel.is_cancelled());
    assert_eq!(connection.queued_prompt_payloads.lock().await.len(), 1);
    driver.release_seed.notify_one();
    let (_, _, later) = input_started(&mut entries).await;
    assert_eq!(connection.active_turn.turn_id(), Some(2));
    later.cancel();
    join_turn(&connection).await;
    assert!(connection.queued_prompt_payloads.lock().await.is_empty());
}

#[tokio::test]
async fn composer_priority_now_interrupts_and_next_falls_back_to_its_own_turn() {
    use orchestrator::prompt::mid_turn_input::MidTurnInputSource;
    let (_endpoint, _socket, sink) = captured_sink().await;
    let (connection, driver, mut entries) = input_connection();
    connection.handshaken.store(true, Ordering::SeqCst);
    connection
        .handle_send_prompt("seed".into(), vec![], Some(1))
        .await;
    let (_, _, seed_cancel) = input_started(&mut entries).await;
    for (id, priority) in [(2, "later"), (3, "next"), (4, "invalid")] {
        connection
            .on_frame(composer_request(id, priority), sink.clone())
            .await;
    }
    assert!(!seed_cancel.is_cancelled());
    connection.on_frame(composer_request(5, "now"), sink).await;
    assert!(seed_cancel.is_cancelled());
    let adapter = crate::driver::MsgQueueMidTurnInput::new(connection.queue_handle())
        .with_claims(connection.mid_turn_claims());
    assert!(
        adapter.take_mid_turn_batch().await.unwrap().is_none(),
        "a cancelled owner cannot claim Next"
    );
    driver.release_seed.notify_one();
    for id in [5, 3, 2, 4] {
        let (_, _, cancel) = input_started(&mut entries).await;
        assert_eq!(connection.active_turn.turn_id(), Some(id));
        assert!(!cancel.is_cancelled());
        cancel.cancel();
    }
    join_turn(&connection).await;
    assert!(connection.queued_prompt_payloads.lock().await.is_empty());
}

#[tokio::test]
async fn queued_images_and_turn_id_survive_mid_turn_drain_and_targeted_cancel() {
    let (connection, driver, mut entries) = input_connection();
    connection
        .handle_send_prompt("seed".into(), Vec::new(), Some(1))
        .await;
    let (_, _, seed_cancel) = input_started(&mut entries).await;
    connection.loop_runtime.begin_tick("old loop tick".into());
    connection
        .handle_send_prompt("follow-up".into(), images(), Some(2))
        .await;
    assert!(
        connection.queue.take_mid_turn_prompt().await.is_none(),
        "the text-only SDK adapter must not consume a prompt carrying attachments or identity"
    );
    driver.release_seed.notify_one();
    let (text, attachments, follow_cancel) = input_started(&mut entries).await;
    assert_eq!(
        text.string_units(""),
        Some("follow-up".encode_utf16().collect())
    );
    assert_eq!(attachments, images());
    assert_eq!(connection.active_turn.turn_id(), Some(2));
    assert!(
        connection.loop_runtime.in_flight_prompt().is_none(),
        "a queued human input must not inherit a prior loop tick"
    );
    connection.cancel_active_turn(Some(1)).await;
    assert!(
        !follow_cancel.is_cancelled(),
        "a stale seed cancel cannot cancel its successor"
    );
    connection.cancel_active_turn(Some(2)).await;
    assert!(follow_cancel.is_cancelled());
    assert!(!seed_cancel.is_cancelled());
    join_turn(&connection).await;
    assert!(connection.queued_prompt_payloads.lock().await.is_empty());
}

#[tokio::test]
async fn cancelling_queued_identity_removes_only_that_prompt() {
    let (connection, driver, mut entries) = input_connection();
    connection
        .handle_send_prompt("seed".into(), Vec::new(), Some(1))
        .await;
    let (_, _, seed_cancel) = input_started(&mut entries).await;
    connection
        .handle_send_prompt("cancel before start".into(), images(), Some(2))
        .await;
    connection.cancel_active_turn(Some(2)).await;
    assert!(!seed_cancel.is_cancelled());
    assert!(connection.queue.is_empty().await);
    assert!(connection.queued_prompt_payloads.lock().await.is_empty());
    driver.release_seed.notify_one();
    join_turn(&connection).await;
    assert!(
        entries.try_recv().is_err(),
        "cancelled queued input must never reach the model driver"
    );
}

#[tokio::test]
async fn editing_only_withdraws_the_requested_waiting_turn() {
    let (connection, driver, mut entries) = input_connection();
    let (_endpoint, mut socket, sink) = captured_sink().await;
    connection.handshaken.store(true, Ordering::SeqCst);
    let withdraw = |turn_id: u64| {
        connection.on_frame(
            Frame::Request(BridgeRequest {
                trace_context: None,
                id: turn_id,
                method: "withdraw_queued_prompt".into(),
                params: serialize_source(&serde_json::json!({"turn_id": turn_id})).unwrap(),
            }),
            sink.clone(),
        )
    };
    connection
        .handle_send_prompt("seed".into(), Vec::new(), Some(1))
        .await;
    let (_, _, seed) = input_started(&mut entries).await;
    for id in [2, 3] {
        connection
            .handle_send_prompt("same text".into(), Vec::new(), Some(id))
            .await;
    }
    connection
        .on_frame(
            Frame::Request(BridgeRequest {
                trace_context: None,
                id: 9,
                method: "withdraw_queued_prompt".into(),
                params: serialize_source(&serde_json::json!({"action": "capabilities"})).unwrap(),
            }),
            sink.clone(),
        )
        .await;
    let Frame::Response(support) = next_frame(&mut socket).await else {
        panic!("expected capability response")
    };
    assert!(deserialize_source::<bool>(&support.result.unwrap()).unwrap());
    assert_eq!(connection.queued_prompt_payloads.lock().await.len(), 2);
    for (id, expected) in [(3, true), (3, false), (1, false)] {
        withdraw(id).await;
        let Frame::Response(reply) = next_frame(&mut socket).await else {
            panic!("expected withdrawal response")
        };
        assert_eq!(reply.id, id);
        assert_eq!(
            deserialize_source::<bool>(&reply.result.unwrap()).unwrap(),
            expected
        );
    }
    assert!(!seed.is_cancelled());
    driver.release_seed.notify_one();
    let (_, _, follow) = input_started(&mut entries).await;
    assert_eq!(connection.active_turn.turn_id(), Some(2));
    withdraw(2).await;
    let Frame::Response(reply) = next_frame(&mut socket).await else {
        panic!("expected withdrawal response")
    };
    assert!(!deserialize_source::<bool>(&reply.result.unwrap()).unwrap());
    assert!(!follow.is_cancelled());
    assert!(connection.queue.is_empty().await);
    connection.cancel_active_turn(Some(2)).await;
    join_turn(&connection).await;
}

#[tokio::test]
async fn uncorrelated_text_keeps_legacy_mid_turn_delivery() {
    let (connection, driver, mut entries) = input_connection();
    connection
        .handle_send_prompt("seed".into(), Vec::new(), Some(1))
        .await;
    input_started(&mut entries).await;
    connection
        .handle_send_prompt("folded text".into(), Vec::new(), None)
        .await;
    assert_eq!(
        connection
            .queue
            .take_mid_turn_prompt()
            .await
            .as_ref()
            .and_then(|text| text.string_at("")),
        Some("folded text")
    );
    assert!(connection.queued_prompt_payloads.lock().await.is_empty());
    driver.release_seed.notify_one();
    join_turn(&connection).await;
    assert!(entries.try_recv().is_err());
}

#[tokio::test]
async fn batch_selection_serializes_complete_prompt_publication() {
    use std::{future::Future, task::Poll};
    let (connection, _, _) = input_connection();
    connection.turn_running.store(true, Ordering::SeqCst);
    let plain = prompt_command("old text".into());
    let plain_id = plain.uuid.clone();
    connection.queue.enqueue(plain).await;
    let payloads = connection.queued_prompt_payloads.lock().await;
    let mut selection = Box::pin(batchable_prompt_snapshot(
        &connection.queue,
        &connection.queued_prompt_payloads,
        &connection.turn_handoff,
    ));
    // Park exactly between acquiring admission and reading metadata. A prompt
    // publication must remain blocked throughout both metadata and queue reads.
    std::future::poll_fn(|cx| {
        assert!(selection.as_mut().poll(cx).is_pending());
        Poll::Ready(())
    })
    .await;
    assert!(connection.turn_handoff.try_lock().is_err());
    let mut publication =
        Box::pin(connection.handle_send_prompt("new attachment".into(), images(), Some(2)));
    std::future::poll_fn(|cx| {
        assert!(publication.as_mut().poll(cx).is_pending());
        Poll::Ready(())
    })
    .await;
    drop(payloads);
    let batch = selection.await;
    assert_eq!(
        batch.iter().map(|c| c.uuid.as_str()).collect::<Vec<_>>(),
        vec![plain_id.as_str()]
    );
    publication.await;
    let queued = connection.queue.snapshot().await;
    let complete = queued
        .iter()
        .find(|c| c.text() == Some("new attachment"))
        .unwrap();
    assert!(connection
        .queued_prompt_payloads
        .lock()
        .await
        .contains_key(&complete.uuid));
    assert_eq!(complete.priority, QueuePriority::Later);
    connection.cancel_active_turn(Some(2)).await;
    assert_eq!(connection.queue.len().await, 1);
}

#[tokio::test]
async fn cron_claim_identity_and_metadata_fence_stale_failure_completion() {
    let connection = BridgeConnection::new();
    let emitted = Arc::new(Notify::new());
    let temp = tempfile::tempdir().unwrap();
    let firer = Arc::new(HostCronFirer::new(
        Arc::new(ObservedSink {
            inner: connection.event_sink(),
            emitted: emitted.clone(),
        }),
        temp.path().into(),
        connection.cron_requests_handle(),
    ));
    let first = automation_request("retried-occurrence");
    assert!(
        first.task.automation.as_ref().unwrap().runs.is_empty(),
        "use the actual SDK claimed snapshot contract"
    );
    let first_id = crate::cron_host::transport_run_id(&first);
    let first_running = firer.clone();
    let first_job = tokio::spawn(async move { first_running.fire_automation(&first).await });
    emitted.notified().await;
    let mut produced = Vec::new();
    connection
        .cron_requests
        .replay(|event| {
            produced.push(event);
            true
        })
        .await;
    firer
        .complete(
            &first_id,
            None,
            None,
            Some("busy: target is running".into()),
        )
        .await;
    assert!(first_job.await.unwrap().unwrap_err().starts_with("busy:"));

    let mut second = automation_request("retried-occurrence");
    second.claim_generation = 2;
    let second_id = crate::cron_host::transport_run_id(&second);
    assert_ne!(first_id, second_id);
    let second_running = firer.clone();
    let second_job = tokio::spawn(async move { second_running.fire_automation(&second).await });
    emitted.notified().await;
    connection
        .cron_requests
        .replay(|event| {
            produced.push(event);
            true
        })
        .await;
    // Failure replies have no session identity; only the claim token fences them.
    firer
        .complete(&first_id, None, None, Some("late old failure".into()))
        .await;
    assert!(!second_job.is_finished());
    assert!(firer.pending.lock().await.contains_key(&second_id));
    for (index, event) in produced.iter().enumerate() {
        let ClientEvent::CronRunRequested { run_id, task } = event else {
            panic!("expected execution request")
        };
        let run = &task.automation.as_ref().unwrap().runs[0];
        assert_eq!(run.id, "retried-occurrence");
        assert_eq!(run.claim_generation, Some(index as u64 + 1));
        assert_eq!(
            run_id,
            &format!(
                "lingxi-cron-claim-v1:[\"retried-occurrence\",{}]",
                index + 1
            )
        );
    }
    // Rust and Electron consume one wire fixture. Ignore only process/time
    // values; all protocol fields and claim/admission metadata must agree.
    fn normalize(mut events: serde_json::Value) -> serde_json::Value {
        for event in events.as_array_mut().unwrap() {
            let task = event.get_mut("task").unwrap();
            task.as_object_mut().unwrap().remove("next_run_at");
            for run in task["automation"]["runs"].as_array_mut().unwrap() {
                run.as_object_mut().unwrap().remove("ownerPid");
            }
        }
        events
    }
    let shared_fixture: serde_json::Value =
        if let Some(path) = std::env::var_os("LINGXI_EXPORT_CRON_CLAIM_FIXTURE") {
            // Explicit opt-in export for refreshing the shared Electron fixture
            // from these actual Rust SDK events, not a hand-authored wire shape.
            let mut json = serde_json::to_string_pretty(&produced).unwrap();
            json.push('\n');
            std::fs::write(path, &json).unwrap();
            serde_json::from_str(&json).unwrap()
        } else {
            serde_json::from_str(include_str!(
                "../../../electron/test/fixtures/cron-claim-replay.json"
            ))
            .unwrap()
        };
    assert_eq!(
        normalize(serde_json::to_value(&produced).unwrap()),
        normalize(shared_fixture)
    );
    firer
        .complete(
            &second_id,
            Some("new-session".into()),
            Some("success".into()),
            None,
        )
        .await;
    assert_eq!(second_job.await.unwrap().unwrap().summary, "success");
}

#[tokio::test]
async fn cancelling_delivered_cron_replays_only_recovery_until_termination_confirmed() {
    let connection = BridgeConnection::new();
    let emitted = Arc::new(Notify::new());
    let temp = tempfile::tempdir().unwrap();
    let firer = Arc::new(HostCronFirer::new(
        Arc::new(ObservedSink {
            inner: connection.event_sink(),
            emitted: emitted.clone(),
        }),
        temp.path().into(),
        connection.cron_requests_handle(),
    ));
    let request = automation_request("possibly-running");
    let wire_id = crate::cron_host::transport_run_id(&request);
    let running = firer.clone();
    let job = tokio::spawn(async move { running.fire_automation(&request).await });
    emitted.notified().await;
    connection.cron_requests.replay(|_| true).await;
    connection.cron_requests.disconnected().await;
    assert!(firer
        .cancel_run("possibly-running")
        .await
        .unwrap_err()
        .contains("not confirmed termination"));
    let mut replayed = Vec::new();
    connection
        .cron_requests
        .replay(|event| {
            replayed.push(event);
            true
        })
        .await;
    assert_eq!(replayed.len(), 1);
    let ClientEvent::CronRunRequested { run_id, task } = &replayed[0] else {
        panic!("expected recovery request")
    };
    assert_eq!(run_id, &wire_id);
    assert_eq!(
        task.automation.as_ref().unwrap().runs[0].error.as_deref(),
        Some(crate::cron_host::HOST_CANCEL_REQUESTED)
    );
    assert!(!job.is_finished());
    firer
        .complete(&wire_id, None, None, Some("cancelled: host stopped".into()))
        .await;
    assert!(job.await.unwrap().is_err());
    firer.cancel_run("possibly-running").await.unwrap();
}

#[tokio::test]
async fn dropped_cron_producer_rejects_late_binding_until_real_host_completion() {
    let connection = BridgeConnection::new();
    let (first_endpoint, mut socket, sink) = captured_sink().await;
    assert!(connection.claim_outbound(&sink).await);
    connection.handle_hello(1, hello()).await;
    assert!(matches!(next_frame(&mut socket).await, Frame::Response(_)));
    let emitted = Arc::new(Notify::new());
    let temp = tempfile::tempdir().unwrap();
    let firer = Arc::new(HostCronFirer::new(
        Arc::new(ObservedSink {
            inner: connection.event_sink(),
            emitted: emitted.clone(),
        }),
        temp.path().into(),
        connection.cron_requests_handle(),
    ));
    let request = automation_request("producer-dropped");
    let wire_id = crate::cron_host::transport_run_id(&request);
    let running = firer.clone();
    let job = tokio::spawn(async move { running.fire_automation(&request).await });
    emitted.notified().await;
    assert!(matches!(
        next_frame(&mut socket).await,
        Frame::Event(ClientEvent::CronRunRequested { .. })
    ));
    // This is the scheduler's actual shutdown order: drop the outer firing
    // future/receiver, then ask the firer to cancel and join its owned resources.
    job.abort();
    assert!(job.await.unwrap_err().is_cancelled());
    assert!(firer.cancel_run("producer-dropped").await.is_err());
    firer
        .started(
            &wire_id,
            CRON_TEST_SESSION,
            CRON_TEST_PATH,
            "code",
            Some(CRON_TEST_SCOPE),
        )
        .await;
    assert!(matches!(next_frame(&mut socket).await,
        Frame::Event(ClientEvent::CronRunBound { run_id, error: Some(error) })
        if run_id == wire_id && error.starts_with("cancelled:")));
    // The old host handler can lose its result on disconnect. Reconnect must
    // recover that same cached result without admitting another execution.
    connection.close_connection(Some(&sink)).await;
    let (second_endpoint, mut reconnected, second_sink) = captured_sink().await;
    assert!(connection.claim_outbound(&second_sink).await);
    connection.handle_hello(2, hello()).await;
    assert!(matches!(
        next_frame(&mut reconnected).await,
        Frame::Response(_)
    ));
    let Frame::Event(ClientEvent::CronRunRequested { run_id, task }) =
        next_frame(&mut reconnected).await
    else {
        panic!("expected cancellation result recovery")
    };
    assert_eq!(run_id, wire_id);
    let run = &task.automation.unwrap().runs[0];
    assert_eq!(
        run.error.as_deref(),
        Some(crate::cron_host::HOST_CANCEL_REQUESTED)
    );
    assert!(
        run.started_at.is_none(),
        "cancelled before binding must stay unstarted"
    );
    // The cached host completion removes ownership even though the original
    // firing receiver is gone. The next scheduler settlement can release it.
    firer
        .complete(
            &wire_id,
            None,
            None,
            Some("cancelled: Host refused the revoked bind".into()),
        )
        .await;
    firer.cancel_run("producer-dropped").await.unwrap();
    assert!(firer.pending.lock().await.is_empty());
    connection.close_connection(Some(&second_sink)).await;
    drop(socket);
    drop(reconnected);
    first_endpoint.shutdown().await;
    second_endpoint.shutdown().await;
}

#[tokio::test]
async fn cron_binding_and_cancellation_are_serialized() {
    use std::{future::Future, task::Poll};
    let connection = BridgeConnection::new();
    let emitted = Arc::new(Notify::new());
    let temp = tempfile::tempdir().unwrap();
    let firer = Arc::new(HostCronFirer::new(
        Arc::new(ObservedSink {
            inner: connection.event_sink(),
            emitted: emitted.clone(),
        }),
        temp.path().into(),
        connection.cron_requests_handle(),
    ));
    let request = automation_request("binding-race");
    let wire_id = crate::cron_host::transport_run_id(&request);
    let running = firer.clone();
    let job = tokio::spawn(async move { running.fire_automation(&request).await });
    emitted.notified().await;
    // The actual SDK bind blocks on its durable store lock. While it is parked,
    // cancellation must not get past the claim lock and revoke a cloned input.
    let durable_store = cron::lock_cron_file().await;
    let mut binding = Box::pin(firer.started(
        &wire_id,
        CRON_TEST_SESSION,
        CRON_TEST_PATH,
        "code",
        Some(CRON_TEST_SCOPE),
    ));
    std::future::poll_fn(|cx| {
        assert!(binding.as_mut().poll(cx).is_pending());
        Poll::Ready(())
    })
    .await;
    assert!(firer.pending.try_lock().is_err());
    let mut cancellation = Box::pin(firer.cancel_run("binding-race"));
    std::future::poll_fn(|cx| {
        assert!(cancellation.as_mut().poll(cx).is_pending());
        Poll::Ready(())
    })
    .await;
    drop(durable_store);
    binding.await;
    assert!(cancellation.await.is_err());
    firer
        .complete(
            &wire_id,
            None,
            None,
            Some("cancelled: Host acknowledged stop".into()),
        )
        .await;
    assert!(job.await.unwrap().is_err());
    firer.cancel_run("binding-race").await.unwrap();
}

#[tokio::test]
async fn cron_started_rejects_retargeted_source_without_publishing_a_bound_receipt() {
    let connection = BridgeConnection::new();
    let (endpoint, mut socket, sink) = captured_sink().await;
    assert!(connection.claim_outbound(&sink).await);
    connection.handle_hello(1, hello()).await;
    assert!(matches!(next_frame(&mut socket).await, Frame::Response(_)));
    let emitted = Arc::new(Notify::new());
    let temp = tempfile::tempdir().unwrap();
    let fs = crate::HostFileSystem::new(temp.path().into());
    let mut request = automation_request("source-changed");
    let config = request.task.automation.as_mut().unwrap();
    config.run_mode = cron::automation::RunMode::SelectedSession;
    config.target_session_id = Some(CRON_TEST_SESSION.into());
    config.target_session_transcript_path = Some(CRON_TEST_PATH.into());
    config.target_session_mode = Some("code".into());
    config.target_session_scope_key = Some(CRON_TEST_SCOPE.into());
    let wire_id = crate::cron_host::transport_run_id(&request);
    let mut task = request.task.clone();
    task.automation
        .as_mut()
        .unwrap()
        .target_session_transcript_path =
        Some("/other/11111111-2222-4333-8444-555555555555.jsonl".into());
    task.automation.as_mut().unwrap().runs = serde_json::from_value(
        serde_json::to_value(
            crate::cron_host::requested_task(&request)
                .automation
                .unwrap()
                .runs,
        )
        .unwrap(),
    )
    .unwrap();
    cron::tasks_file::write_automation_tasks_body(
        &fs,
        temp.path(),
        &serde_json::to_string(&serde_json::json!({"tasks":[task]})).unwrap(),
    )
    .await
    .unwrap();
    let firer = Arc::new(HostCronFirer::new(
        Arc::new(ObservedSink {
            inner: connection.event_sink(),
            emitted: emitted.clone(),
        }),
        temp.path().into(),
        connection.cron_requests_handle(),
    ));
    let running = firer.clone();
    let job = tokio::spawn(async move { running.fire_automation(&request).await });
    emitted.notified().await;
    assert!(matches!(
        next_frame(&mut socket).await,
        Frame::Event(ClientEvent::CronRunRequested { .. })
    ));
    firer
        .started(
            &wire_id,
            CRON_TEST_SESSION,
            CRON_TEST_PATH,
            "code",
            Some(CRON_TEST_SCOPE),
        )
        .await;
    assert!(matches!(
        next_frame(&mut socket).await,
        Frame::Event(ClientEvent::CronRunBound { run_id, error: Some(error) })
            if run_id == wire_id && error.starts_with("cancelled:")
    ));
    let stored = std::fs::read_to_string(cron::scheduled_tasks_path(temp.path())).unwrap();
    let persisted = cron::parse_tasks(&stored);
    let config = persisted.tasks[0].automation.as_ref().unwrap();
    assert_eq!(
        config.target_session_transcript_path.as_deref(),
        Some("/other/11111111-2222-4333-8444-555555555555.jsonl")
    );
    assert_eq!(config.runs[0].status, cron::AutomationRunStatus::Cancelled);
    assert!(config.runs[0].session_id.is_none());
    connection.cron_requests.disconnected().await;
    let mut replayed = Vec::new();
    connection
        .cron_requests
        .replay(|event| {
            replayed.push(event);
            true
        })
        .await;
    let ClientEvent::CronRunRequested { task, .. } = &replayed[0] else {
        panic!("expected unbound request replay")
    };
    assert!(task.automation.as_ref().unwrap().runs[0]
        .started_at
        .is_none());
    firer
        .complete(
            &wire_id,
            None,
            None,
            Some("cancelled: rejected stale source".into()),
        )
        .await;
    assert!(job.await.unwrap().is_err());
    connection.close_connection(Some(&sink)).await;
    drop(socket);
    endpoint.shutdown().await;
}

struct ImmediateMetadataRouter;

#[async_trait]
impl CommandRouter for ImmediateMetadataRouter {
    async fn route(&self, _: ClientCommand, _: Arc<dyn ClientEventSink>) {}

    async fn session_metadata(
        &self,
        request: Utf16JsonProjection,
    ) -> Result<Utf16JsonProjection, String> {
        assert_eq!(request.string_at("/action"), Some("capture"));
        assert!(request.string_at("/receipt").is_none());
        Utf16JsonProjection::parse(r#"{"receipt":"underlying-writer-receipt"}"#)
            .map_err(|error| error.to_string())
    }
}

#[tokio::test]
async fn session_metadata_socket_reuses_capacity_over_limit() {
    let connection =
        Arc::new(BridgeConnection::new().bind_router(Arc::new(ImmediateMetadataRouter)));
    let endpoint = bridge::McpEndpoint::start_on_ephemeral_port_with_pump(connection.clone())
        .await
        .unwrap();
    endpoint.set_auth_token("connection-regression-token".into());
    let mut socket = connect_authenticated(&endpoint).await;

    let hello_request = Frame::Request(BridgeRequest {
        trace_context: None,
        id: 1,
        method: "hello".into(),
        params: serialize_source(&hello()).unwrap(),
    });
    socket
        .send(Message::Text(
            serde_json::to_string(&hello_request).unwrap(),
        ))
        .await
        .unwrap();
    assert!(matches!(next_frame(&mut socket).await, Frame::Response(_)));

    for index in 0..(SessionMetadataReceipts::LIMIT + 1) {
        let token = uuid::Uuid::new_v4().to_string();
        let capture_id = 2 + index as u64 * 2;
        let capture = Frame::Request(BridgeRequest {
            trace_context: None,
            id: capture_id,
            method: "session_metadata".into(),
            params: serialize_source(&serde_json::json!({
                "action":"capture", "receipt":token,
                "sessionId":"11111111-2222-4333-8444-555555555555",
                "transcriptPath":"/tmp/11111111-2222-4333-8444-555555555555.jsonl",
                "sessionMode":"code"
            }))
            .unwrap(),
        });
        socket
            .send(Message::Text(serde_json::to_string(&capture).unwrap()))
            .await
            .unwrap();
        let Frame::Response(captured) = next_frame(&mut socket).await else {
            panic!("expected capture response")
        };
        assert_eq!(captured.id, capture_id);
        assert!(captured.error.is_none());
        assert_eq!(
            captured.result.unwrap().string_at("/receipt"),
            Some(token.as_str())
        );

        let release = Frame::Request(BridgeRequest {
            trace_context: None,
            id: capture_id + 1,
            method: "session_metadata".into(),
            params: serialize_source(&serde_json::json!({"action":"release", "receipt":token}))
                .unwrap(),
        });
        socket
            .send(Message::Text(serde_json::to_string(&release).unwrap()))
            .await
            .unwrap();
        let Frame::Response(released) = next_frame(&mut socket).await else {
            panic!("expected release response")
        };
        assert_eq!(released.id, capture_id + 1);
        assert!(released.error.is_none());
        assert_eq!(
            released
                .result
                .unwrap()
                .at_pointer("/ok")
                .and_then(|v| v.as_bool()),
            Some(true)
        );
    }

    assert!(connection
        .metadata_receipts
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .receipts
        .is_empty());
    drop(socket);
    endpoint.shutdown().await;
}

#[tokio::test]
async fn bound_cron_claim_replays_for_result_recovery_then_retires_on_completion() {
    let connection = BridgeConnection::new();
    let (first_endpoint, mut first_socket, first_sink) = captured_sink().await;
    assert!(connection.claim_outbound(&first_sink).await);
    connection.handle_hello(1, hello()).await;
    assert!(matches!(
        next_frame(&mut first_socket).await,
        Frame::Response(_)
    ));
    let emitted = Arc::new(Notify::new());
    let temp = tempfile::tempdir().unwrap();
    let fs = crate::HostFileSystem::new(temp.path().into());
    let request = automation_request("bound-occurrence");
    let wire_id = crate::cron_host::transport_run_id(&request);
    // Restore the same running claim in the real SDK durable task store.
    let mut task = request.task.clone();
    let dto = crate::cron_host::requested_task(&request);
    task.automation.as_mut().unwrap().runs =
        serde_json::from_value(serde_json::to_value(dto.automation.unwrap().runs).unwrap())
            .unwrap();
    cron::tasks_file::write_automation_tasks_body(
        &fs,
        temp.path(),
        &serde_json::to_string(&serde_json::json!({"tasks":[task]})).unwrap(),
    )
    .await
    .unwrap();
    let firer = Arc::new(HostCronFirer::new(
        Arc::new(ObservedSink {
            inner: connection.event_sink(),
            emitted: emitted.clone(),
        }),
        temp.path().into(),
        connection.cron_requests_handle(),
    ));
    let running = firer.clone();
    let job = tokio::spawn(async move { running.fire_automation(&request).await });
    emitted.notified().await;
    assert!(matches!(
        next_frame(&mut first_socket).await,
        Frame::Event(ClientEvent::CronRunRequested { .. })
    ));
    firer
        .started(
            &wire_id,
            CRON_TEST_SESSION,
            CRON_TEST_PATH,
            "code",
            Some(CRON_TEST_SCOPE),
        )
        .await;
    let bound = next_frame(&mut first_socket).await;
    assert!(
        matches!(&bound,
        Frame::Event(ClientEvent::CronRunBound { run_id, error: None }) if run_id == &wire_id),
        "actual bind acknowledgement: {bound:?}"
    );
    let stored = std::fs::read_to_string(cron::scheduled_tasks_path(temp.path())).unwrap();
    let persisted = cron::parse_tasks(&stored);
    let persisted_run = &persisted.tasks[0].automation.as_ref().unwrap().runs[0];
    assert_eq!(persisted_run.session_id.as_deref(), Some(CRON_TEST_SESSION));
    assert_eq!(
        persisted_run.session_transcript_path.as_deref(),
        Some(CRON_TEST_PATH)
    );
    assert_eq!(persisted_run.session_mode.as_deref(), Some("code"));
    assert_eq!(
        persisted_run.session_scope_key.as_deref(),
        Some(CRON_TEST_SCOPE)
    );
    connection.close_connection(Some(&first_sink)).await;

    let (second_endpoint, mut second_socket, second_sink) = captured_sink().await;
    assert!(connection.claim_outbound(&second_sink).await);
    connection.handle_hello(2, hello()).await;
    assert!(matches!(
        next_frame(&mut second_socket).await,
        Frame::Response(_)
    ));
    let Frame::Event(ClientEvent::CronRunRequested { run_id, task }) =
        next_frame(&mut second_socket).await
    else {
        panic!("bound claim must replay for result recovery")
    };
    assert_eq!(run_id, wire_id);
    let run = &task.automation.unwrap().runs[0];
    assert_eq!(run.id, "bound-occurrence");
    assert_eq!(run.session_id.as_deref(), Some(CRON_TEST_SESSION));
    assert_eq!(run.session_transcript_path.as_deref(), Some(CRON_TEST_PATH));
    assert_eq!(run.session_mode.as_deref(), Some("code"));
    assert_eq!(run.session_scope_key.as_deref(), Some(CRON_TEST_SCOPE));
    assert!(run.started_at.is_some());
    firer
        .complete(
            &wire_id,
            Some(CRON_TEST_SESSION.into()),
            Some("original result".into()),
            None,
        )
        .await;
    assert_eq!(job.await.unwrap().unwrap().summary, "original result");
    connection.close_connection(Some(&second_sink)).await;
    assert!(connection.claim_outbound(&second_sink).await);
    connection.handle_hello(3, hello()).await;
    assert!(matches!(
        next_frame(&mut second_socket).await,
        Frame::Response(_)
    ));
    assert!(
        tokio::time::timeout(Duration::from_millis(30), second_socket.next())
            .await
            .is_err()
    );
    connection.close_connection(Some(&second_sink)).await;
    drop(first_socket);
    drop(second_socket);
    first_endpoint.shutdown().await;
    second_endpoint.shutdown().await;
}

#[tokio::test]
async fn unowned_question_publication_during_close_finishes_and_is_joined() {
    use std::{future::Future, task::Poll};
    let connection = BridgeConnection::new();
    let broker = Arc::new(AskUserQuestionBroker::new(connection.event_sink()));
    let (question_tx, question_rx) = mpsc::channel(1);
    let connection = connection.bind_ask_user_question(broker.clone(), question_rx);
    let (endpoint, socket, sink) = captured_sink().await;
    // Park the actual broker publisher in FrameEventSink after it marks the
    // request PUBLICATION_IN_FLIGHT. There is deliberately no turn owner.
    let outbound = connection.out.lock().await;
    let (response_tx, response_rx) = tokio::sync::oneshot::channel();
    question_tx
        .send(AskUserQuestionExchange {
            lifetime: Default::default(),
            questions: Vec::new(),
            timeout_secs: None,
            resp_tx: response_tx,
        })
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        while broker.pending_count().await == 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let mut closing = Box::pin(connection.close_connection(None));
    std::future::poll_fn(|cx| {
        assert!(closing.as_mut().poll(cx).is_pending());
        Poll::Ready(())
    })
    .await;
    assert!(connection.connection_admission.try_lock().is_err());
    let mut reconnect = Box::pin(connection.claim_outbound(&sink));
    std::future::poll_fn(|cx| {
        assert!(reconnect.as_mut().poll(cx).is_pending());
        Poll::Ready(())
    })
    .await;
    drop(outbound);
    tokio::time::timeout(Duration::from_secs(2), closing)
        .await
        .unwrap();
    assert!(response_rx.await.is_err());
    assert_eq!(broker.pending_count().await, 0);
    assert!(connection.question_rejections.lock().unwrap().is_empty());
    assert!(reconnect.await);
    connection.close_connection(Some(&sink)).await;
    drop(question_tx);
    drop(socket);
    endpoint.shutdown().await;
}

#[tokio::test]
async fn mod_ui_request_uses_correlated_unscoped_reply_while_turn_is_active() {
    let connection = BridgeConnection::new();
    let (endpoint, mut socket, sink) = captured_sink().await;
    connection.close_connection(Some(&sink)).await;
    assert!(connection.claim_outbound(&sink).await);
    connection.handle_hello(3, hello()).await;
    assert!(matches!(next_frame(&mut socket).await, Frame::Response(_)));

    let _turn_owner = connection.active_turn.begin(Some(7));
    connection.turn_running.store(true, Ordering::SeqCst);
    connection
        .dispatch(ClientCommand::UiClientModule {
            request_id: "module-active-turn".into(),
            plugin: "unavailable-plugin".into(),
        })
        .await;

    assert!(matches!(
        next_frame(&mut socket).await,
        Frame::Event(ClientEvent::UiControlResult {
            request_id,
            response_json: None,
            metadata_json: None,
            error: Some(_),
        }) if request_id == "module-active-turn"
    ));
    for (command, expected_id) in [
        (
            ClientCommand::UiPress {
                request_id: "parent-press-active-turn".into(),
                request_json: r#"{"subtype":"ui_press","plugin":"review","handle":1}"#.into(),
            },
            "parent-press-active-turn",
        ),
        (
            ClientCommand::UiInput {
                request_id: "parent-input-active-turn".into(),
                request_json: r#"{"subtype":"ui_input","plugin":"review","handle":1,"kind":"change","value":"x"}"#.into(),
            },
            "parent-input-active-turn",
        ),
        (
            ClientCommand::UiSelect {
                request_id: "parent-select-active-turn".into(),
                request_json: r#"{"subtype":"ui_select","plugin":"review","handle":1,"value":"x"}"#.into(),
            },
            "parent-select-active-turn",
        ),
    ] {
        connection.dispatch(command).await;
        assert!(matches!(
            next_frame(&mut socket).await,
            Frame::Event(ClientEvent::UiControlResult {
                request_id,
                response_json: None,
                metadata_json: None,
                error: Some(_),
            }) if request_id == expected_id
        ));
    }
    connection
        .event_sink()
        .emit(ClientEvent::UiInvalidate {
            instances_json: Some("[]".into()),
            uuid: "invalidate-1".into(),
            session_id: "session-1".into(),
        })
        .await;
    assert!(matches!(
        next_frame(&mut socket).await,
        Frame::Event(ClientEvent::UiInvalidate {
            uuid,
            session_id,
            ..
        }) if uuid == "invalidate-1" && session_id == "session-1"
    ));
    connection
        .event_sink()
        .emit(ClientEvent::UiClientFrame {
            runtime_id: "runtime-1".into(),
            frame_json: r#"{"type":"ui.render"}"#.into(),
        })
        .await;
    assert!(matches!(
        next_frame(&mut socket).await,
        Frame::Event(ClientEvent::UiClientFrame { runtime_id, .. })
            if runtime_id == "runtime-1"
    ));

    connection.close_connection(Some(&sink)).await;
    drop(socket);
    endpoint.shutdown().await;
}

struct ModUiClientModuleDriver {
    requests: std::sync::Mutex<Vec<Utf16JsonProjection>>,
}

#[async_trait]
impl TurnDriver for ModUiClientModuleDriver {
    async fn run_turn(&self, _prompt: Utf16JsonProjection) {}

    async fn mod_ui_control(
        &self,
        request: Utf16JsonProjection,
    ) -> Result<lingxi_core::host::orchestrator::ModUiControlOutcome, lingxi_core::host::HandleError>
    {
        self.requests.lock().unwrap().push(request.clone());
        let plugin = request.string_at("/plugin").unwrap_or_default();
        if plugin == "review" {
            Ok(lingxi_core::host::orchestrator::ModUiControlOutcome {
                response: Utf16JsonProjection::parse(
                    r#"{"plugin":"review","hash":"module-hash","modules":[{"module":"hooks/board.tsx","entry":"surface:///hooks/board.tsx","component":"default"}]}"#,
                )
                .expect("static client-module manifest is valid JSON"),
                render_revision: None,
                client_runtime_epochs: Default::default(),
                client_state_token: None,
            })
        } else {
            Err(lingxi_core::host::HandleError::ActionFailed(format!(
                "ui_client_module: plugin {plugin} is not loaded or its hooks module names no surface module"
            )))
        }
    }
}

#[tokio::test]
async fn mod_ui_client_module_forwards_driver_success_and_missing_plugin_error_while_turn_active() {
    let driver = Arc::new(ModUiClientModuleDriver {
        requests: std::sync::Mutex::new(Vec::new()),
    });
    let unbound_connection = BridgeConnection::new();
    let gate = Arc::new(AdapterPermissionGate::new(
        unbound_connection.permission_sink(),
    ));
    let connection = unbound_connection.bind(gate, driver.clone());
    let (endpoint, mut socket, sink) = captured_sink().await;
    connection.close_connection(Some(&sink)).await;
    assert!(connection.claim_outbound(&sink).await);
    connection.handle_hello(3, hello()).await;
    assert!(matches!(next_frame(&mut socket).await, Frame::Response(_)));

    let _turn_owner = connection.active_turn.begin(Some(7));
    connection.turn_running.store(true, Ordering::SeqCst);
    connection
        .dispatch(ClientCommand::UiClientModule {
            request_id: "module-review".into(),
            plugin: "review".into(),
        })
        .await;
    match next_frame(&mut socket).await {
        Frame::Event(ClientEvent::UiControlResult {
            request_id,
            response_json: Some(response_json),
            metadata_json: None,
            error: None,
        }) => {
            assert_eq!(request_id, "module-review");
            let response: serde_json::Value = serde_json::from_str(&response_json).unwrap();
            assert_eq!(response["plugin"], "review");
            assert_eq!(response["modules"][0]["module"], "hooks/board.tsx");
        }
        frame => panic!("expected successful module manifest reply, got {frame:?}"),
    }

    connection
        .dispatch(ClientCommand::UiClientModule {
            request_id: "module-missing".into(),
            plugin: "unavailable-plugin".into(),
        })
        .await;
    match next_frame(&mut socket).await {
        Frame::Event(ClientEvent::UiControlResult {
            request_id,
            response_json: None,
            metadata_json: None,
            error: Some(error),
        }) => {
            assert_eq!(request_id, "module-missing");
            assert!(error.contains("unavailable-plugin is not loaded"));
        }
        frame => panic!("expected unavailable-plugin error reply, got {frame:?}"),
    }

    let requests = driver.requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert!(requests
        .iter()
        .all(|request| request.string_at("/subtype") == Some("ui_client_module")));
    assert_eq!(requests[0].string_at("/plugin"), Some("review"));
    assert_eq!(requests[1].string_at("/plugin"), Some("unavailable-plugin"));

    connection.close_connection(Some(&sink)).await;
    drop(socket);
    endpoint.shutdown().await;
}
