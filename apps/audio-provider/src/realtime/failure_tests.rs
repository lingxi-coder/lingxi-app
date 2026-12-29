//! Exercise the wire format rather than injecting only pre-classified errors.
use super::*;
use futures::{stream, StreamExt};
use sdk::providers::openai::realtime::OpenAiRealtimeCodec;

struct Frames(Vec<Value>);
#[async_trait::async_trait]
impl RealtimeTransport for Frames {
    async fn connect(
        &self,
        _: RealtimeConnectRequest,
    ) -> Result<RealtimeConnection, RealtimeError> {
        let frames = self
            .0
            .iter()
            .map(|v| Ok(RealtimeFrame::text(v.to_string())))
            .collect::<Vec<_>>();
        Ok(RealtimeConnection {
            outbound: Box::new(Frames(Vec::new())),
            inbound: stream::iter(frames).chain(stream::pending()).boxed(),
        })
    }
}

#[async_trait::async_trait]
impl RealtimeSink for Frames {
    async fn send(&mut self, _: RealtimeFrame) -> Result<(), RealtimeError> {
        Ok(())
    }
    async fn ping(&mut self, _: Bytes) -> Result<(), RealtimeError> {
        Ok(())
    }
    fn abort(&mut self) {}
    async fn close(&mut self, _: RealtimeClose) -> Result<(), RealtimeError> {
        Ok(())
    }
}

async fn isolated_failure(raw: Value, continuous: bool) -> Vec<Value> {
    let transport = Frames(vec![
        json!({"type":"session.created","session":{}}),
        json!({"type":"response.created","response":{"id":"turn"}}),
        // A late failure with a different response id cannot end this turn.
        json!({"type":"response.done","response":{"id":"old","status":"failed",
            "status_details":{"error":{"code":"insufficient_quota"}}}}),
        raw,
    ]);
    let (session, driver) = RealtimeSession::connect(
        &transport,
        RealtimeConnectRequest {
            endpoint: "wss://fixture.invalid".into(),
            headers: vec![],
            max_frame_bytes: 0,
        },
        Arc::new(OpenAiRealtimeCodec::default()),
        RealtimeLimits::default(),
    )
    .await
    .unwrap();
    let driver = tokio::spawn(driver.run());
    let (control, events) = session.into_parts();
    let (_tx, inputs) = mpsc::channel(1);
    let (output, mut rx) = mpsc::channel(16);
    let run = IsolatedRun {
        control,
        events,
        inputs,
        output,
        cancel: CancellationToken::new(),
    };
    let result = tokio::time::timeout(
        Duration::from_secs(3),
        run_isolated(run, "gpt-realtime-2.1", continuous),
    )
    .await
    .expect("provider error must not wait for the normal response timeout");
    assert!(result.is_err());
    driver.abort();
    let mut responses = Vec::new();
    while let Some(event) = rx.recv().await {
        if let Some(projected) =
            canonical_agent_event(event, &json!({"type":"session_ready"})).unwrap()
        {
            responses.push(projected);
        }
    }
    responses
}

#[tokio::test]
async fn top_level_and_nested_provider_failures_end_both_capture_modes_with_a_safe_reason() {
    for (code, expected) in [
        ("insufficient_quota", "quota_exhausted"),
        ("rate_limit_exceeded", "rate_limited"),
        ("invalid_api_key", "needs_auth"),
    ] {
        let error = json!({"code":code,"message":"private account detail"});
        for continuous in [false, true] {
            for nested in [false, true] {
                let raw = if nested {
                    json!({"type":"response.done","response":{"id":"turn","status":"failed",
                        "usage":{"total_tokens":9},"status_details":{"type":"failed","error":error}}})
                } else {
                    json!({"type":"error","error":error})
                };
                let events = isolated_failure(raw, continuous).await;
                assert_eq!(
                    events.iter().filter(|e| e["type"] == "usage").count(),
                    usize::from(nested)
                );
                assert_eq!(events.iter().filter(|e| e["type"] == "error").count(), 1);
                assert!(!events
                    .iter()
                    .any(|e| e["type"] == "turn_completed" || e["type"] == "agent_turn_completed"));
                assert_eq!(events.last().unwrap()["reasonCode"], expected, "{events:?}");
                assert!(!format!("{events:?}").contains("private"));
            }
        }
    }
}

#[test]
fn failed_status_alone_never_fabricates_a_quota_or_a_success() {
    let failed = canonical_event(
        RealtimeEvent::TurnCompleted {
            turn_id: Some("r".into()),
            status: Some("failed".into()),
        },
        &Value::Null,
    )
    .unwrap()
    .unwrap();
    assert_eq!(failed["type"], "error");
    assert!(failed.get("reasonCode").is_none());
    let limited = public_provider_error(Some("rate_limit_exceeded"), "quota_exhausted");
    assert_eq!(limited["reasonCode"], "rate_limited");
    let quota = public_provider_error(None, "You exceeded your current quota");
    assert_eq!(quota["reasonCode"], "quota_exhausted");
}

#[tokio::test]
async fn forwarder_publishes_one_error_before_cleanup_and_discards_late_success() {
    let (tx, rx) = mpsc::channel(3);
    let (output, mut visible) = mpsc::channel(1);
    let cancel = CancellationToken::new();
    let registration = RegistrationPart(Arc::new(RegistrationCompletion {
        remaining: AtomicUsize::new(1),
        registration: Arc::new(Registration {
            pending: Arc::new(Mutex::new(BTreeMap::new())),
            id: "operation".into(),
            removed: AtomicBool::new(false),
        }),
    }));
    let (release, close) = tokio::sync::oneshot::channel();
    let agent = tokio::spawn(async move {
        let _ = close.await;
        Err(("provider_error", "cleanup failed"))
    });
    let forwarder = tokio::spawn(forward_realtime_events(
        rx,
        agent,
        output,
        json!({}),
        json!({}),
        "session".into(),
        "operation".into(),
        cancel.child_token(),
        cancel.child_token(),
        registration,
    ));
    for code in ["insufficient_quota", "invalid_api_key"] {
        tx.send(RealtimeAgentOutput::Provider(
            RealtimeEvent::ProviderError {
                code: Some(code.into()),
                message: "redacted".into(),
            },
        ))
        .await
        .unwrap();
    }
    tx.send(RealtimeAgentOutput::AgentTurnCompleted {
        turn_id: "t".into(),
    })
    .await
    .unwrap();
    drop(tx);
    let event = tokio::time::timeout(Duration::from_secs(1), visible.recv())
        .await
        .unwrap()
        .unwrap();
    let event: Value = serde_json::from_str(&event).unwrap();
    assert_eq!(event["operationId"], "operation");
    assert_eq!(event["reasonCode"], "quota_exhausted");
    release.send(()).unwrap();
    let end: Value = serde_json::from_str(&visible.recv().await.unwrap()).unwrap();
    assert_eq!(end["type"], "closed");
    assert!(visible.recv().await.is_none());
    forwarder.await.unwrap();
}

#[tokio::test]
async fn chat_recording_keeps_the_quota_reason_without_the_provider_body() {
    let wire = Arc::new(crate::tests::NativeWireCapture {
        rejection: Some(429),
        ..Default::default()
    });
    let host = AudioProviderHost::test_with_transport(wire.clone(), Some("fixture"));
    let mut context = super::tests::prepared();
    context.session_profile_name = "openai".into();
    context.profile_name = Some("openai".into());
    let request = host.parse(&json!({
        "operationId":"chat-credit", "kind":"realtime", "interaction":"chat_voice",
        "question":"describe", "cloud":{"binding":"explicit_profile","profileId":"openai","modelId":"gpt-audio-1.5"}
    }).to_string()).unwrap();
    let (lane, mut events) = chat_reply::start(&host, request, context, ())
        .await
        .unwrap();
    let ready: Value = serde_json::from_str(&events.recv().await.unwrap()).unwrap();
    assert_eq!(ready["type"], "session_ready");
    lane.send_audio(vec![0; 3200]).unwrap();
    lane.commit_input().unwrap();
    let raw = tokio::time::timeout(Duration::from_secs(5), events.recv())
        .await
        .unwrap()
        .unwrap();
    let failure: Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(failure["type"], "error");
    assert_eq!(failure["reasonCode"], "quota_exhausted", "{failure}");
    assert_eq!(failure["operationId"], "chat-credit");
    assert!(!raw.contains("private-provider-detail"));
    assert_eq!(wire.sent.lock().unwrap().len(), 1);
    lane.close().await.unwrap();
}

#[tokio::test]
async fn failure_delivery_keeps_ready_detail_but_releases_a_blocked_sender_on_cancel() {
    let (output, mut rx) = mpsc::channel(1);
    let cancel = CancellationToken::new();
    let error = || RealtimeEvent::ProviderError {
        code: Some("insufficient_quota".into()),
        message: "fixture".into(),
    };
    assert!(send_failure_part(&output, &cancel, error()).await);
    let blocked = send_failure_part(&output, &cancel, error());
    tokio::pin!(blocked);
    tokio::select! {
        biased;
        _ = &mut blocked => panic!("full queue must apply backpressure"),
        _ = tokio::task::yield_now() => {}
    }
    cancel.cancel();
    assert!(!tokio::time::timeout(Duration::from_secs(1), blocked)
        .await
        .expect("a cancelled session must release a blocked failure sender"));
    assert!(matches!(
        rx.recv().await,
        Some(RealtimeAgentOutput::Provider(RealtimeEvent::ProviderError { code: Some(code), .. }))
            if code == "insufficient_quota"
    ));
    assert!(rx.try_recv().is_err());
    // If both arms are ready, preserve the approved error delivery.
    assert!(send_failure_part(&output, &cancel, error()).await);
}
