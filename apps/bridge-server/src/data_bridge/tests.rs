use super::*;
use serde_json::json;
use tokio::sync::mpsc;
use tool_data::{Agent, AgentKind, DataRequest};

struct Sink(mpsc::UnboundedSender<ClientEvent>);
#[async_trait]
impl AudioRequestSink for Sink {
    async fn emit_request(&self, event: ClientEvent) -> bool {
        self.0.send(event).is_ok()
    }
}
fn fixture() -> (
    Arc<DataBridge>,
    DataResponder,
    mpsc::UnboundedReceiver<ClientEvent>,
) {
    let (tx, rx) = mpsc::unbounded_channel();
    let (host, responder) = new_data_bridge(Arc::new(Sink(tx)));
    (host, responder, rx)
}
fn call() -> DataCall {
    DataCall {
        request: DataRequest::DescribeDataset {
            dataset: "orders".into(),
        },
        agent: Agent {
            kind: AgentKind::Session,
            id: "s1".into(),
        },
        call_id: "toolu_1".into(),
    }
}
async fn request(events: &mut mpsc::UnboundedReceiver<ClientEvent>) -> (String, String) {
    match events.recv().await.unwrap() {
        ClientEvent::DataRequest {
            request_id,
            call_json,
            timeout_ms,
        } => {
            assert_eq!(timeout_ms, 60_000);
            (request_id, call_json)
        }
        other => panic!("unexpected {other:?}"),
    }
}

#[tokio::test]
async fn the_matching_response_resolves_the_call_and_late_ones_are_ignored() {
    let (host, responder, mut events) = fixture();
    let operation = tokio::spawn(async move { host.call(call(), CancellationToken::new()).await });
    let (id, call_json) = request(&mut events).await;
    assert_eq!(
        serde_json::from_str::<Value>(&call_json).unwrap(),
        json!({"request":{"action":"describeDataset","dataset":"orders"},"agent":{"kind":"session","id":"s1"},"callId":"toolu_1"})
    );
    assert!(!responder.resolve("00000000-0000-4000-8000-000000000000", r#"{"result":1}"#));
    assert!(responder.resolve(&id, r#"{"result":{"dataset":"orders"}}"#));
    assert_eq!(
        operation.await.unwrap().unwrap(),
        json!({"dataset":"orders"})
    );
    assert!(!responder.resolve(&id, r#"{"result":2}"#));
}

#[tokio::test]
async fn refusals_keep_their_code_and_signed_out_is_unavailable() {
    for (reply, expected) in [
        (
            r#"{"error":{"code":"CONFLICT","message":"revision"}}"#,
            DataError::Refused {
                code: "CONFLICT".into(),
                message: Some("revision".into()),
            },
        ),
        (
            r#"{"error":{"code":"DATA_SIGNED_OUT"}}"#,
            DataError::Unavailable,
        ),
        (r#"{"error":{"code":"DATA_TIMEOUT"}}"#, DataError::Timeout),
        (
            r#"{"result":1,"error":{"code":"X"}}"#,
            DataError::Refused {
                code: "DATA_UNAVAILABLE".into(),
                message: None,
            },
        ),
    ] {
        let (host, responder, mut events) = fixture();
        let operation =
            tokio::spawn(async move { host.call(call(), CancellationToken::new()).await });
        let (id, _) = request(&mut events).await;
        assert!(responder.resolve(&id, reply));
        assert_eq!(operation.await.unwrap().unwrap_err(), expected, "{reply}");
    }
}

#[tokio::test]
async fn cancelling_sends_data_cancel_and_teardown_ends_calls() {
    let (host, responder, mut events) = fixture();
    let cancellation = CancellationToken::new();
    let token = cancellation.clone();
    let caller = host.clone();
    let operation = tokio::spawn(async move { caller.call(call(), token).await });
    let (id, _) = request(&mut events).await;
    cancellation.cancel();
    assert_eq!(operation.await.unwrap().unwrap_err(), DataError::Cancelled);
    match events.recv().await.unwrap() {
        ClientEvent::DataCancel { request_id } => assert_eq!(request_id, id),
        other => panic!("unexpected {other:?}"),
    }
    let operation = tokio::spawn(async move { host.call(call(), CancellationToken::new()).await });
    let _ = request(&mut events).await;
    responder.drain();
    assert_eq!(
        operation.await.unwrap().unwrap_err(),
        DataError::Unavailable
    );
}

#[tokio::test]
async fn ordered_ids_allow_reverse_completion_and_new_sockets() {
    let (host, responder, mut events) = fixture();
    let spawn = || {
        let caller = host.clone();
        tokio::spawn(async move { caller.call(call(), CancellationToken::new()).await })
    };
    let calls: Vec<_> = (0..8).map(|_| spawn()).collect();
    let mut ids = vec![];
    for n in 1..=8 {
        let (id, _) = request(&mut events).await;
        assert!(id.starts_with(&format!("00000000-{n:04x}-8")));
        ids.push(id);
    }
    assert!(matches!(
        host.call(call(), CancellationToken::new()).await,
        Err(DataError::Refused { .. })
    ));
    for id in ids.iter().rev() {
        assert!(responder.resolve(id, r#"{"result":true}"#));
    }
    for task in calls {
        assert_eq!(task.await.unwrap().unwrap(), json!(true));
    }
    responder.drain();
    let fresh = spawn();
    let (id, _) = request(&mut events).await;
    assert!(!responder.resolve(&ids[0], r#"{"result":false}"#));
    assert!(responder.resolve(&id, r#"{"result":true}"#));
    assert_eq!(fresh.await.unwrap().unwrap(), json!(true));
}
