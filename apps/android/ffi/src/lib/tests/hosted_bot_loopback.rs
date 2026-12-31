//! Drive the exported hosted turn through the real provider and orchestrator.
//! Only a synthetic account and a loopback Messages endpoint are used.
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use harness_runtime::mobile::{build_mobile_engine, MobileConfig, MobileEngineHandle};
use lingxi_core::host::{
    InMemorySecureStorage, SecureStorage, SecureStorageBackend, SecureStorageError,
};
use lingxi_core::types::SecureStorageData;
use serde_json::{json, Value};

use super::{FakeListener, HostFakePlatform, RecordingPermissionSink};
use crate::hosted_bot::{
    run_cancellable_hosted_bot_turn, run_hosted_bot_turn, HostedBotCancellation,
};

const MODEL: &str = "claude-sonnet-4-6";

/// Exercise the encrypted-store account path without writing real credentials
/// to a device, the keychain, a process-global variable or a persistent store.
#[derive(Default)]
struct FixtureStorage(InMemorySecureStorage);

#[async_trait::async_trait]
impl SecureStorage for FixtureStorage {
    async fn store(
        &self,
        service: &str,
        account: &str,
        data: SecureStorageData,
    ) -> Result<(), SecureStorageError> {
        self.0.store(service, account, data).await
    }

    async fn retrieve(
        &self,
        service: &str,
        account: &str,
    ) -> Result<Option<SecureStorageData>, SecureStorageError> {
        self.0.retrieve(service, account).await
    }

    async fn delete(&self, service: &str, account: &str) -> Result<(), SecureStorageError> {
        self.0.delete(service, account).await
    }

    async fn list(&self, service: &str) -> Result<Vec<String>, SecureStorageError> {
        self.0.list(service).await
    }

    fn is_encrypted(&self) -> bool {
        true
    }

    fn backend(&self) -> SecureStorageBackend {
        SecureStorageBackend::EncryptedFile
    }
}

fn engine(root: &std::path::Path, server: &TcpListener) -> Arc<MobileEngineHandle> {
    let mut platform = HostFakePlatform::new(root.to_owned());
    platform.storage = Some(Arc::new(FixtureStorage::default()));
    let config = MobileConfig {
        cwd: root.to_owned(),
        lingxi_home: root.join(branding::DOT_DIR),
        workspace_trusted: true,
        memory_provider: Some(orchestrator::prompt::real_provider()),
        api_base: format!("http://{}", server.local_addr().unwrap()),
        default_model: MODEL.into(),
        ..MobileConfig::default()
    };
    let handle = build_mobile_engine(
        config,
        Arc::new(platform),
        Arc::new(FakeListener::default()),
        Arc::new(RecordingPermissionSink::default()),
    )
    .expect("test mobile engine");
    handle.runtime().block_on(async {
        let before: Value = serde_json::from_str(&handle.provider_accounts_snapshot().await.unwrap()).unwrap();
        assert!(before["accounts"].as_array().unwrap().is_empty());
        handle.provider_account_command(json!({
            "action":"add", "expectedRevision":before["configRevision"], "providerId":"anthropic",
            "executionBindingId":"anthropic", "displayName":"Hosted Bot fixture", "authKind":"api_key",
        }).to_string(), Some("loopback-fixture-only".into())).await.expect("test account");
    });
    handle
}

fn request(socket: &TcpStream) -> Value {
    socket
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut reader = BufReader::new(socket);
    let mut length = None;
    let mut authenticated = false;
    for line in reader.by_ref().lines() {
        let line = line.unwrap();
        if line.is_empty() {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            if k.eq_ignore_ascii_case("content-length") {
                length = Some(v.trim().parse::<usize>().unwrap());
            }
            if k.eq_ignore_ascii_case("x-api-key") && v.trim() == "loopback-fixture-only" {
                authenticated = true;
            }
        }
    }
    assert!(
        authenticated,
        "only the ephemeral test account should be used"
    );
    let length = length.expect("request length");
    assert!(length <= 1024 * 1024);
    let mut payload = vec![0; length];
    reader.read_exact(&mut payload).unwrap();
    serde_json::from_slice(&payload).unwrap()
}

fn respond(mut socket: TcpStream, step: usize) {
    let (block, delta, stop) = if step == 1 {
        (
            json!({"type":"tool_use","id":"toolu_hosted_fixture","name":"StructuredOutput","input":{}}),
            json!({"type":"input_json_delta","partial_json":json!({"target":"editor-001","request":"Check the draft","expectReply":true,"text":""}).to_string()}),
            "tool_use",
        )
    } else {
        (
            json!({"type":"text","text":""}),
            json!({"type":"text_delta","text":"Fixture answer"}),
            "end_turn",
        )
    };
    let frames = [
        json!({"type":"message_start","message":{"id":format!("msg_fixture_{step}"),"type":"message","role":"assistant","model":MODEL,"content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":4,"output_tokens":0}}}),
        json!({"type":"content_block_start","index":0,"content_block":block}),
        json!({"type":"content_block_delta","index":0,"delta":delta}),
        json!({"type":"content_block_stop","index":0}),
        json!({"type":"message_delta","delta":{"stop_reason":stop,"stop_sequence":null},"usage":{"output_tokens":4}}),
        json!({"type":"message_stop"}),
    ];
    let body = frames
        .iter()
        .map(|frame| {
            format!(
                "event: {}\ndata: {frame}\n\n",
                frame["type"].as_str().unwrap()
            )
        })
        .collect::<String>();
    write!(socket,"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).unwrap();
}

#[test]
fn hosted_bot_roundtrip_uses_only_published_instructions_and_structured_output() {
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    server.set_nonblocking(true).unwrap();
    let root = tempfile::tempdir().unwrap();
    std::fs::write(
        root.path().join(branding::MEMORY_FILE),
        "SECRET_PERSONAL_INSTRUCTIONS",
    )
    .unwrap();
    let handle = engine(root.path(), &server);
    let listings = &handle.inner().routable_listings;
    assert!(
        listings
            .iter()
            .any(|row| row.provider_id == "anthropic" && row.request_model == MODEL),
        "missing loopback route, profiles: {:?}",
        listings
            .iter()
            .take(12)
            .map(|row| (&row.provider_id, &row.request_model))
            .collect::<Vec<_>>()
    );
    let requests = Mutex::new(Vec::new());
    let (done, stopped) = std::sync::mpsc::channel();
    std::thread::scope(|threads| {
        let captured = &requests;
        let provider = threads.spawn(move || {
            let mut step = 0;
            let deadline = Instant::now() + Duration::from_secs(40);
            while Instant::now() < deadline {
                match server.accept() {
                    Ok((socket, _)) => {
                        socket.set_nonblocking(false).unwrap();
                        let payload = request(&socket);
                        captured.lock().unwrap().push(payload);
                        respond(socket, step);
                        step += 1;
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        if !matches!(
                            stopped.recv_timeout(Duration::from_millis(5)),
                            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
                        ) {
                            break;
                        }
                    }
                    Err(error) => panic!("loopback server: {error}"),
                }
            }
        });
        let replies = handle.runtime().block_on(async {
            let mut results = Vec::new();
            for (role, prompt, offers) in [
                ("Published role A", "First task", "[]"),
                (
                    "Published role B",
                    "Second task",
                    r#"[{"sharedBotId":"editor-001","name":"Editor","canWait":true}]"#,
                ),
            ] {
                let result = tokio::time::timeout(
                    Duration::from_secs(15),
                    run_hosted_bot_turn(
                        handle.clone(),
                        format!("anthropic/{MODEL}"),
                        role.into(),
                        prompt.into(),
                        offers.into(),
                    ),
                )
                .await;
                results.push(result);
            }
            results
        });
        let _ = done.send(());
        provider.join().unwrap();
        let requests = requests.lock().unwrap();
        assert!(
            requests.len() >= 2,
            "received {} requests; hosted results: {replies:?}",
            requests.len()
        );
        for (index, request) in requests.iter().enumerate() {
            let body = request.to_string();
            assert!(!body.contains("SECRET_PERSONAL_INSTRUCTIONS"));
            assert!(!body.contains(&root.path().display().to_string()));
            assert_eq!(request["model"], MODEL);
            assert!(body.contains(if index == 0 {
                "Published role A"
            } else {
                "Published role B"
            }));
            assert!(body.contains(if index == 0 {
                "First task"
            } else {
                "Second task"
            }));
            let tools = request["tools"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or_default();
            if index == 0 {
                assert!(tools.is_empty());
            } else {
                assert!(!body.contains("First task") && !body.contains("Published role A"));
                assert_eq!(tools.len(), 1);
                assert_eq!(tools[0]["name"], "StructuredOutput");
            }
        }
        let mut replies = replies.into_iter().map(|result| {
            serde_json::from_str::<Value>(&result.expect("turn deadline").expect("hosted reply"))
                .unwrap()
        });
        assert_eq!(replies.next().unwrap(), json!({"text":"Fixture answer"}));
        assert_eq!(
            replies.next().unwrap(),
            json!({"delegate":{"target":"editor-001","request":"Check the draft","expectReply":true}})
        );
    })
}

#[test]
fn background_expiration_stops_an_inflight_request() {
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    server.set_nonblocking(true).unwrap();
    let root = tempfile::tempdir().unwrap();
    let handle = engine(root.path(), &server);
    let cancelled = HostedBotCancellation::new();
    std::thread::scope(|threads| {
        let token = cancelled.clone();
        let (done, receiver) = std::sync::mpsc::channel();
        let provider = threads.spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(10);
            while Instant::now() < deadline {
                if let Ok((socket, _)) = server.accept() {
                    socket.set_nonblocking(false).unwrap();
                    let _ = request(&socket);
                    token.cancel();
                    // Do not reply until the Rust future actually returned.
                    receiver.recv_timeout(Duration::from_secs(4)).unwrap();
                    return;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            panic!("no model request");
        });
        handle.runtime().block_on(async {
            let result = tokio::time::timeout(
                Duration::from_secs(12),
                run_cancellable_hosted_bot_turn(
                    handle.clone(),
                    format!("anthropic/{MODEL}"),
                    "Role".into(),
                    "Prompt".into(),
                    "[]".into(),
                    cancelled.clone(),
                ),
            )
            .await;
            done.send(()).unwrap();
            assert!(result.expect("expired turn still active").is_err());
        });
        provider.join().unwrap();
    });
}
