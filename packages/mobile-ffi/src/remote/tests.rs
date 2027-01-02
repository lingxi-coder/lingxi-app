//! Host tests of `remote.rs`: conversions, the delta rule, the callback bridges,
//! and a whole pairing / attach / prompt flow against the viewer crate's fake desktop.

use super::*;
use remote_control_client::clock::ManualClock;
use remote_control_client::messages::{
    RemoteBotProject, RemoteBotWorkspace, RemoteBotWorkspaceRequest,
};
use remote_control_client::rpc::RemoteErrorCode;
use remote_control_client::rtdb::MemoryRtdb;
use remote_control_client::session::SessionError;
use remote_control_client::testing::FakePeerNetwork;
use serde_json::{json, Value};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::AtomicBool;
use std::task::Poll;
use std::time::Duration;

// The fake desktop of the viewer crate's own integration tests (it only uses that
// crate's public API), so the flow below talks to a real tunnel and handshake.
#[path = "../../../remote-control-client/tests/support/host.rs"]
mod fake_host;
use fake_host::FakeHost;

const UID: &str = "user-1";

async fn assert_pending<F: Future>(mut future: Pin<&mut F>) {
    std::future::poll_fn(|cx| {
        assert!(future.as_mut().poll(cx).is_pending());
        Poll::Ready(())
    })
    .await;
}

// ---------------------------------------------------------------------------
// Doubles
// ---------------------------------------------------------------------------

#[derive(Default)]
struct StoreState {
    identity: Option<Vec<u8>>,
    pins: HashMap<String, RemotePinnedHostFfi>,
    identity_stores: u32,
    identity_deletes: u32,
}

#[derive(Default)]
struct FakeKeyStore {
    state: Arc<Mutex<StoreState>>,
    fail_pin_writes: Arc<AtomicBool>,
}

impl FakeKeyStore {
    fn boxed(&self) -> Box<dyn PlatformRemoteKeyStore> {
        Box::new(Self {
            state: Arc::clone(&self.state),
            fail_pin_writes: Arc::clone(&self.fail_pin_writes),
        })
    }
}

#[async_trait]
impl PlatformRemoteKeyStore for FakeKeyStore {
    async fn load_identity(&self) -> Result<Option<Vec<u8>>, RemoteFfiError> {
        Ok(self.state.lock().unwrap().identity.clone())
    }
    async fn store_identity(&self, pkcs8: Vec<u8>) -> Result<(), RemoteFfiError> {
        let mut state = self.state.lock().unwrap();
        state.identity = Some(pkcs8);
        state.identity_stores += 1;
        Ok(())
    }
    async fn delete_identity(&self) -> Result<(), RemoteFfiError> {
        let mut state = self.state.lock().unwrap();
        state.identity = None;
        state.identity_deletes += 1;
        Ok(())
    }
    async fn load_pinned_host(
        &self,
        host_id: String,
    ) -> Result<Option<RemotePinnedHostFfi>, RemoteFfiError> {
        Ok(self.state.lock().unwrap().pins.get(&host_id).cloned())
    }
    async fn store_pinned_host(&self, host: RemotePinnedHostFfi) -> Result<(), RemoteFfiError> {
        if self.fail_pin_writes.load(Ordering::SeqCst) {
            return Err(RemoteFfiError::KeyStore {
                message: "disk full".into(),
            });
        }
        self.state
            .lock()
            .unwrap()
            .pins
            .insert(host.host_id.clone(), host);
        Ok(())
    }
    async fn delete_pinned_host(&self, host_id: String) -> Result<(), RemoteFfiError> {
        self.state.lock().unwrap().pins.remove(&host_id);
        Ok(())
    }
}

#[derive(Debug, Clone)]
enum Seen {
    State(RemoteConnectionStateFfi),
    Hosts(Vec<RemoteHostFfi>),
    HostsFailed(String),
    Sessions(String, Vec<RemoteSessionSummaryFfi>),
    Session(Box<RemoteSessionUpdateFfi>),
}

#[derive(Default)]
struct Recorder {
    seen: Mutex<Vec<Seen>>,
}

impl Recorder {
    fn all(&self) -> Vec<Seen> {
        self.seen.lock().unwrap().clone()
    }
    fn states(&self) -> Vec<RemoteConnectionStateFfi> {
        self.all()
            .into_iter()
            .filter_map(|s| match s {
                Seen::State(state) => Some(state),
                _ => None,
            })
            .collect()
    }
    fn session_updates(&self) -> Vec<RemoteSessionUpdateFfi> {
        self.all()
            .into_iter()
            .filter_map(|s| match s {
                Seen::Session(update) => Some(*update),
                _ => None,
            })
            .collect()
    }
    fn last_hosts(&self) -> Option<Vec<RemoteHostFfi>> {
        self.all().into_iter().rev().find_map(|s| match s {
            Seen::Hosts(hosts) => Some(hosts),
            _ => None,
        })
    }
}

#[async_trait]
impl PlatformRemoteListener for Recorder {
    async fn on_connection_state(&self, state: RemoteConnectionStateFfi) {
        self.seen.lock().unwrap().push(Seen::State(state));
    }
    async fn on_hosts(&self, hosts: Vec<RemoteHostFfi>) {
        self.seen.lock().unwrap().push(Seen::Hosts(hosts));
    }
    async fn on_hosts_failed(&self, message: String) {
        self.seen.lock().unwrap().push(Seen::HostsFailed(message));
    }
    async fn on_sessions(&self, host_id: String, sessions: Vec<RemoteSessionSummaryFfi>) {
        self.seen
            .lock()
            .unwrap()
            .push(Seen::Sessions(host_id, sessions));
    }
    async fn on_session_update(&self, update: RemoteSessionUpdateFfi) {
        self.seen
            .lock()
            .unwrap()
            .push(Seen::Session(Box::new(update)));
    }
}

#[derive(Debug, Clone, PartialEq)]
enum SeenBots {
    Bots(String, RemoteBotsStateFfi),
    Threads(String, String, RemoteBotThreadsStateFfi),
}

/// The app's Bots listener; clones share what was heard.
#[derive(Default, Clone)]
struct BotsRecorder {
    seen: Arc<Mutex<Vec<SeenBots>>>,
}

impl BotsRecorder {
    fn all(&self) -> Vec<SeenBots> {
        self.seen.lock().unwrap().clone()
    }
}

#[async_trait]
impl PlatformRemoteBotsListener for BotsRecorder {
    async fn on_bots(&self, host_id: String, state: RemoteBotsStateFfi) {
        self.seen
            .lock()
            .unwrap()
            .push(SeenBots::Bots(host_id, state));
    }
    async fn on_bot_threads(
        &self,
        host_id: String,
        bot_id: String,
        state: RemoteBotThreadsStateFfi,
    ) {
        self.seen
            .lock()
            .unwrap()
            .push(SeenBots::Threads(host_id, bot_id, state));
    }
}

/// Lets every ready task run without advancing paused time, then polls.
async fn until(what: &str, mut done: impl FnMut() -> bool) {
    for i in 0..2000 {
        for _ in 0..64 {
            tokio::task::yield_now().await;
        }
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(if i < 400 { 5 } else { 250 })).await;
    }
    panic!("timed out waiting for {what}");
}

fn record_json(value: Value) -> RemoteRecord {
    serde_json::from_value(value).unwrap()
}

fn message(text: &str) -> MessageDto {
    serde_json::from_value(json!({
        "role": "user",
        "blocks": [{ "type": "text", "text": text }],
    }))
    .or_else(|_| serde_json::from_value(json!({ "role": "user", "blocks": [] })))
    .unwrap()
}

// ---------------------------------------------------------------------------
// Conversions
// ---------------------------------------------------------------------------

#[test]
fn a_known_event_embeds_the_client_event() {
    let record = record_json(json!({
        "type": "event",
        "event": { "type": "turn_started", "turn_id": 4 },
        "truncated": true,
    }));
    match record_to_ffi(&record) {
        RemoteRecordFfi::Event {
            event: ClientEvent::TurnStarted { turn_id },
            truncated,
        } => {
            assert_eq!(turn_id, Some(4));
            assert!(truncated);
        }
        other => panic!("not a turn_started event: {other:?}"),
    }
}

#[test]
fn unknown_events_and_records_become_unsupported() {
    let event = record_json(json!({ "type": "event", "event": { "type": "hologram", "k": 1 } }));
    assert_eq!(
        record_to_ffi(&event),
        RemoteRecordFfi::Unsupported {
            type_name: "hologram".into()
        }
    );
    let record = record_json(json!({ "type": "teleport" }));
    assert_eq!(
        record_to_ffi(&record),
        RemoteRecordFfi::Unsupported {
            type_name: "teleport".into()
        }
    );
}

#[test]
fn prompts_omitted_and_requests_keep_their_fields() {
    let prompt = record_json(json!({
        "type": "prompt", "turn_id": 3, "text": "hi",
        "images": [{ "ref": "r1", "media_type": "image/png" }],
        "origin": "device", "device_name": "Pixel",
    }));
    assert_eq!(
        record_to_ffi(&prompt),
        RemoteRecordFfi::Prompt {
            turn_id: 3,
            text: "hi".into(),
            images: vec![RemoteImageRefFfi {
                image_ref: "r1".into(),
                media_type: "image/png".into()
            }],
            origin: RemotePromptOriginFfi::Device,
            device_name: Some("Pixel".into()),
        }
    );
    for (wire, origin) in [
        ("desktop", RemotePromptOriginFfi::Desktop),
        ("scheduled", RemotePromptOriginFfi::Scheduled),
    ] {
        let record =
            record_json(json!({ "type": "prompt", "turn_id": 1, "text": "x", "origin": wire }));
        match record_to_ffi(&record) {
            RemoteRecordFfi::Prompt {
                origin: got,
                device_name,
                ..
            } => {
                assert_eq!(got, origin);
                assert_eq!(device_name, None);
            }
            other => panic!("{other:?}"),
        }
    }
    let omitted = record_json(
        json!({ "type": "omitted", "event_type": "tool_use_result", "size_bytes": 2_000_000 }),
    );
    assert_eq!(
        record_to_ffi(&omitted),
        RemoteRecordFfi::Omitted {
            event_type: Some("tool_use_result".into()),
            size_bytes: Some(2_000_000)
        }
    );
    let permission = record_json(json!({
        "type": "permission_request",
        "request": { "request_id": 9, "kind": {
            "type": "tool_use_confirm", "tool_name": "Bash",
            "tool_input_json": "{}", "default_allow": false } },
    }));
    match record_to_ffi(&permission) {
        RemoteRecordFfi::PermissionRequest { request } => assert_eq!(request.request_id, 9),
        other => panic!("{other:?}"),
    }
}

fn connection_state(phase: ConnectionPhase) -> ConnectionState {
    ConnectionState {
        phase,
        host_id: "h1".into(),
        transport: None,
        pairing_code: None,
        failure: None,
        attempt: 0,
        retry_at: None,
        host: None,
        ever_ready: false,
    }
}

#[test]
fn connection_states_map_phase_failure_and_host() {
    for (phase, expected) in [
        (ConnectionPhase::Idle, RemoteConnectionPhaseFfi::Idle),
        (
            ConnectionPhase::Connecting,
            RemoteConnectionPhaseFfi::Connecting,
        ),
        (
            ConnectionPhase::AwaitingApproval,
            RemoteConnectionPhaseFfi::Pairing,
        ),
        (ConnectionPhase::Ready, RemoteConnectionPhaseFfi::Ready),
        (
            ConnectionPhase::Reconnecting,
            RemoteConnectionPhaseFfi::Reconnecting,
        ),
        (ConnectionPhase::Failed, RemoteConnectionPhaseFfi::Failed),
    ] {
        assert_eq!(
            connection_state_to_ffi(&connection_state(phase)).phase,
            expected
        );
    }

    let mut state = connection_state(ConnectionPhase::AwaitingApproval);
    state.transport = Some(TransportKind::Tunnel);
    state.pairing_code = Some("123456".into());
    let ffi = connection_state_to_ffi(&state);
    assert_eq!(ffi.pairing_code.as_deref(), Some("123456"));
    assert_eq!(ffi.transport, Some(RemoteTransportFfi::Tunnel));
    assert_eq!(ffi.host_id, "h1");

    let mut state = connection_state(ConnectionPhase::Failed);
    state.failure = Some(ConnectionFailure {
        kind: FailureKind::Revoked,
        detail: Some("revoked".into()),
        auto: false,
    });
    state.retry_at = Some(5);
    state.attempt = 2;
    state.ever_ready = true;
    state.host = Some(remote_control_client::messages::RemoteHostInfo {
        name: "Mac".into(),
        platform: "macos".into(),
        app_version: "1".into(),
    });
    let ffi = connection_state_to_ffi(&state);
    assert_eq!(
        ffi.failure,
        Some(RemoteFailureFfi {
            kind: RemoteFailureKindFfi::Revoked,
            detail: Some("revoked".into()),
            auto_retry: false
        })
    );
    assert_eq!(
        (ffi.retry_at_ms, ffi.attempt, ffi.ever_ready),
        (Some(5), 2, true)
    );
    assert_eq!(ffi.host.unwrap().name, "Mac");
}

#[test]
fn every_failure_kind_has_a_counterpart() {
    let kinds = [
        (FailureKind::Unsupported, RemoteFailureKindFfi::Unsupported),
        (FailureKind::UnknownHost, RemoteFailureKindFfi::UnknownHost),
        (FailureKind::Network, RemoteFailureKindFfi::Network),
        (FailureKind::NoAnswer, RemoteFailureKindFfi::NoAnswer),
        (FailureKind::Closed, RemoteFailureKindFfi::Closed),
        (FailureKind::Capacity, RemoteFailureKindFfi::Capacity),
        (FailureKind::Busy, RemoteFailureKindFfi::Busy),
        (FailureKind::Revoked, RemoteFailureKindFfi::Revoked),
        (FailureKind::Disabled, RemoteFailureKindFfi::Disabled),
        (
            FailureKind::UpgradeRequired,
            RemoteFailureKindFfi::UpgradeRequired,
        ),
        (FailureKind::Denied, RemoteFailureKindFfi::Denied),
        (FailureKind::Expired, RemoteFailureKindFfi::Expired),
        (FailureKind::Rejected, RemoteFailureKindFfi::Rejected),
        (
            FailureKind::Verification,
            RemoteFailureKindFfi::Verification,
        ),
        (
            FailureKind::PairingCodeMismatch,
            RemoteFailureKindFfi::PairingCodeMismatch,
        ),
        (FailureKind::Protocol, RemoteFailureKindFfi::Protocol),
    ];
    for (kind, expected) in kinds {
        assert_eq!(failure_kind(kind), expected);
    }
}

#[test]
fn session_summaries_map_status_and_pending_action() {
    let summary = RemoteSessionSummary {
        activity_json: None,
        session_id: "s1".into(),
        title: "Fix".into(),
        project_label: "app".into(),
        status: RemoteSessionStatus::RequiresAction,
        pending_action: Some(RemotePendingAction::ComputerAccess),
        model: Some("m".into()),
        viewers: 2,
        bot_id: None,
    };
    let ffi = session_summary_to_ffi(&summary);
    assert_eq!(ffi.status, RemoteSessionStatusFfi::RequiresAction);
    assert_eq!(
        ffi.pending_action,
        Some(RemotePendingActionFfi::ComputerAccess)
    );
    assert_eq!((ffi.viewers, ffi.model.as_deref()), (2, Some("m")));
}

fn a_bot(id: &str, status: RemoteBotStatus) -> RemoteBotSummary {
    RemoteBotSummary {
        bot_id: id.into(),
        name: format!("Bot {id}"),
        description: format!("{id} helps"),
        status,
        waiting_threads: 2,
        last_activity_at: Some(1_790_000_000_000),
        pending_workspace_requests: 3,
    }
}

#[test]
fn bots_map_status_waiting_chats_and_activity() {
    let bot = a_bot("b1", RemoteBotStatus::RequiresAction);
    assert_eq!(
        bot_summary_to_ffi(&bot),
        RemoteBotSummaryFfi {
            bot_id: "b1".into(),
            name: "Bot b1".into(),
            description: "b1 helps".into(),
            status: RemoteBotStatusFfi::RequiresAction,
            waiting_threads: 2,
            last_activity_at_ms: Some(1_790_000_000_000),
            pending_workspace_requests: 3,
        }
    );
    for (status, expected) in [
        (RemoteBotStatus::Idle, RemoteBotStatusFfi::Idle),
        (RemoteBotStatus::Running, RemoteBotStatusFfi::Running),
        (
            RemoteBotStatus::RequiresAction,
            RemoteBotStatusFfi::RequiresAction,
        ),
    ] {
        let quiet = RemoteBotSummary {
            last_activity_at: None,
            ..a_bot("b1", status)
        };
        let ffi = bot_summary_to_ffi(&quiet);
        assert_eq!((ffi.status, ffi.last_activity_at_ms), (expected, None));
    }
}

#[test]
fn the_bots_state_keeps_unknown_unavailable_and_no_bots_apart() {
    assert_eq!(
        bots_state_to_ffi(&BotsState::Unknown),
        RemoteBotsStateFfi::Unknown
    );
    assert_eq!(
        bots_state_to_ffi(&BotsState::Unavailable),
        RemoteBotsStateFfi::Unavailable
    );
    assert_eq!(
        bots_state_to_ffi(&BotsState::Bots(Vec::new())),
        RemoteBotsStateFfi::Bots { bots: Vec::new() }
    );
    let state = BotsState::Bots(vec![
        a_bot("b2", RemoteBotStatus::Running),
        a_bot("b1", RemoteBotStatus::Idle),
    ]);
    match bots_state_to_ffi(&state) {
        RemoteBotsStateFfi::Bots { bots } => assert_eq!(
            bots.iter()
                .map(|bot| (bot.bot_id.as_str(), bot.status))
                .collect::<Vec<_>>(),
            [
                ("b2", RemoteBotStatusFfi::Running),
                ("b1", RemoteBotStatusFfi::Idle)
            ],
            "in the computer's order"
        ),
        other => panic!("{other:?}"),
    }
}

#[test]
fn a_bots_folders_map_with_their_modes_and_requests() {
    let folders = BotWorkspacesResult {
        workspaces: vec![
            RemoteBotWorkspace {
                workspace_id: "w1".into(),
                label: "Notes".into(),
                path: "/Users/me/notes".into(),
                mode: RemoteBotWorkspaceMode::Read,
            },
            RemoteBotWorkspace {
                workspace_id: "w2".into(),
                label: "app".into(),
                path: "/Users/me/app".into(),
                mode: RemoteBotWorkspaceMode::Write,
            },
        ],
        projects: vec![RemoteBotProject {
            path: "/Users/me/site".into(),
            label: "site".into(),
        }],
        requests: vec![RemoteBotWorkspaceRequest {
            request_id: "r1".into(),
            path: "/Users/me/data".into(),
            mode: RemoteBotWorkspaceMode::Write,
            reason: "to read the export".into(),
            created_at: 1_790_000_000_000,
        }],
    };
    assert_eq!(
        bot_workspaces_to_ffi(&folders),
        RemoteBotWorkspacesFfi {
            workspaces: vec![
                RemoteBotWorkspaceFfi {
                    workspace_id: "w1".into(),
                    label: "Notes".into(),
                    path: "/Users/me/notes".into(),
                    mode: RemoteBotWorkspaceModeFfi::Read,
                },
                RemoteBotWorkspaceFfi {
                    workspace_id: "w2".into(),
                    label: "app".into(),
                    path: "/Users/me/app".into(),
                    mode: RemoteBotWorkspaceModeFfi::Write,
                },
            ],
            projects: vec![RemoteBotProjectFfi {
                path: "/Users/me/site".into(),
                label: "site".into(),
            }],
            requests: vec![RemoteBotWorkspaceRequestFfi {
                request_id: "r1".into(),
                path: "/Users/me/data".into(),
                mode: RemoteBotWorkspaceModeFfi::Write,
                reason: "to read the export".into(),
                created_at_ms: 1_790_000_000_000,
            }],
        }
    );
    assert_eq!(
        bot_workspaces_to_ffi(&BotWorkspacesResult::default()),
        RemoteBotWorkspacesFfi::default()
    );
    for mode in [
        RemoteBotWorkspaceModeFfi::Read,
        RemoteBotWorkspaceModeFfi::Write,
    ] {
        assert_eq!(
            workspace_mode_to_ffi(workspace_mode_from_ffi(mode)),
            mode,
            "a mode goes there and back"
        );
    }
}

#[test]
fn a_bots_chats_map_like_sessions_and_keep_why_a_listing_failed() {
    let chat = RemoteSessionSummary {
        activity_json: None,
        session_id: "t1".into(),
        title: "Reading list".into(),
        project_label: "Researcher".into(),
        status: RemoteSessionStatus::Idle,
        pending_action: None,
        model: None,
        viewers: 0,
        bot_id: Some("b1".into()),
    };
    assert_eq!(
        bot_threads_state_to_ffi(&BotThreadsState {
            threads: Some(vec![chat.clone()]),
            error: None,
        }),
        RemoteBotThreadsStateFfi {
            threads: Some(vec![session_summary_to_ffi(&chat)]),
            error: None,
        }
    );
    assert_eq!(
        bot_threads_state_to_ffi(&BotThreadsState {
            threads: None,
            error: Some(SessionError {
                code: "not_remote_enabled".into(),
                message: "off".into(),
            }),
        }),
        RemoteBotThreadsStateFfi {
            threads: None,
            error: Some(RemoteSessionErrorFfi {
                code: "not_remote_enabled".into(),
                message: "off".into(),
            }),
        }
    );
    assert_eq!(
        bot_threads_state_to_ffi(&BotThreadsState::default()),
        RemoteBotThreadsStateFfi::default()
    );
    assert_eq!(
        RemoteBotThreadsStateFfi::default(),
        RemoteBotThreadsStateFfi {
            threads: None,
            error: None
        },
        "nothing listed is not an empty list"
    );
}

#[test]
fn a_prompt_a_bot_handed_over_still_reads_as_scheduled_in_its_record() {
    // The foreign enum cannot gain a variant: the Bot comes from `prompt_origin_bot_name`.
    let record = record_json(json!({
        "type": "prompt", "turn_id": 5, "text": "do it", "origin": "bot", "from_bot_name": "Researcher"
    }));
    match record_to_ffi(&record) {
        RemoteRecordFfi::Prompt {
            origin,
            device_name,
            ..
        } => {
            assert_eq!(origin, RemotePromptOriginFfi::Scheduled);
            assert_eq!(device_name, None);
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn images_cross_as_bytes_and_stay_within_two_mib() {
    let encoded = prompt_images(vec![RemotePromptImageFfi {
        media_type: "image/png".into(),
        bytes: vec![1, 2, 3, 4],
    }])
    .unwrap();
    assert_eq!(encoded[0].base64, "AQIDBA==");
    let too_big = prompt_images(vec![RemotePromptImageFfi {
        media_type: "image/png".into(),
        bytes: vec![0; MAX_PROMPT_IMAGE_BYTES + 1],
    }]);
    assert!(matches!(
        too_big,
        Err(RemoteFfiError::InvalidArgument { .. })
    ));
    let image = RemotePromptImageFfi {
        media_type: "image/png".into(),
        bytes: vec![1],
    };
    assert!(matches!(
        prompt_images(vec![image; MAX_IMAGE_ATTACHMENTS + 1]),
        Err(RemoteFfiError::InvalidArgument { .. })
    ));
    assert!(matches!(
        prompt_images(vec![RemotePromptImageFfi {
            media_type: "image/bmp".into(),
            bytes: vec![1]
        }]),
        Err(RemoteFfiError::InvalidArgument { .. })
    ));

    let image = image_from_data_url("data:image/png;base64,AQIDBA==").unwrap();
    assert_eq!(image.media_type, "image/png");
    assert_eq!(image.bytes, vec![1, 2, 3, 4]);
    assert!(image_from_data_url("https://x/y.png").is_err());
    assert!(image_from_data_url("data:image/png;base64,***").is_err());
}

#[test]
fn native_webrtc_connector_is_wired() {
    assert!(webrtc_peer_connector().is_some());
}

// ---------------------------------------------------------------------------
// The delta rule
// ---------------------------------------------------------------------------

fn seq_prompt(seq: u64) -> RemoteSeqRecord {
    RemoteSeqRecord {
        seq,
        record: record_json(
            json!({ "type": "prompt", "turn_id": seq, "text": "p", "origin": "desktop" }),
        ),
    }
}

fn state_with(status: SessionStatus, first: u64, messages: usize, seqs: &[u64]) -> SessionState {
    SessionState {
        session_id: "s1".into(),
        session_mode: Some(SessionModeDto::Chat),
        preview: None,
        status,
        error: None,
        messages: (0..messages).map(|i| message(&i.to_string())).collect(),
        first_message_index: first,
        records: seqs.iter().map(|s| seq_prompt(*s)).collect(),
        pending: RemotePending::default(),
        turn: RemoteTurnState::default(),
        controls: None,
        outgoing: Vec::new(),
        has_older: first > 0,
        loading_older: false,
        answered_elsewhere: false,
    }
}

#[test]
fn the_first_content_replaces_and_later_records_are_appended() {
    let mut marker = SentMarker::new();
    let loading = session_update(&mut marker, &state_with(SessionStatus::Loading, 0, 0, &[]));
    assert!(!loading.replace && loading.records.is_empty() && loading.messages.is_empty());
    assert_eq!(loading.phase, RemoteSessionPhaseFfi::Loading);

    let first = session_update(&mut marker, &state_with(SessionStatus::Live, 5, 2, &[1, 2]));
    assert_eq!(first.session_mode, Some(SessionModeDto::Chat));
    assert!(first.replace);
    assert_eq!((first.messages.len(), first.records.len()), (2, 2));
    assert_eq!(first.first_message_index, 5);

    let next = session_update(
        &mut marker,
        &state_with(SessionStatus::Live, 5, 2, &[1, 2, 3]),
    );
    assert!(!next.replace);
    assert_eq!(
        next.records.iter().map(|r| r.seq).collect::<Vec<_>>(),
        vec![3]
    );
    assert!(next.messages.is_empty() && next.older_messages.is_empty());

    // Only meta changed: nothing to add.
    let same = session_update(
        &mut marker,
        &state_with(SessionStatus::Live, 5, 2, &[1, 2, 3]),
    );
    assert!(!same.replace && same.records.is_empty());
}

#[test]
fn session_mode_changes_are_forwarded_without_replacing_content() {
    let mut marker = SentMarker::new();
    let mut state = state_with(SessionStatus::Live, 0, 1, &[]);
    assert_eq!(
        session_update(&mut marker, &state).session_mode,
        Some(SessionModeDto::Chat)
    );

    state.session_mode = Some(SessionModeDto::Code);
    let changed = session_update(&mut marker, &state);
    assert_eq!(changed.session_mode, Some(SessionModeDto::Code));
    assert!(!changed.replace && changed.messages.is_empty() && changed.records.is_empty());

    state.session_mode = None;
    assert_eq!(session_update(&mut marker, &state).session_mode, None);
}

#[test]
fn an_older_page_crossing_the_ring_boundary_only_sends_the_new_rows() {
    let mut marker = SentMarker::new();
    let mut state = state_with(SessionStatus::Live, 4, 1, &[1]);
    assert!(session_update(&mut marker, &state).replace);
    // Position the held row one slot from the start so the two new
    // messages straddle the physical end of the deque.
    state.messages.reserve(4);
    state.messages.push_back(message("0"));
    state.messages.pop_front();
    state.messages.push_front(message("second"));
    state.messages.push_front(message("first"));
    assert_eq!(state.messages.as_slices().0.len(), 1);
    state.first_message_index = 2;
    state.records.push(seq_prompt(2));
    let next = session_update(&mut marker, &state);
    assert!(!next.replace && next.messages.is_empty());
    assert_eq!(
        next.older_messages,
        vec![message("first"), message("second")]
    );
    assert_eq!(next.records.len(), 1);
    assert_eq!(next.records[0].seq, 2);
    let all = session_update(&mut SentMarker::new(), &state);
    assert_eq!(
        all.messages,
        vec![message("first"), message("second"), message("0")]
    );
}

#[test]
fn an_older_page_is_prepended_and_a_reload_replaces() {
    let mut marker = SentMarker::new();
    session_update(&mut marker, &state_with(SessionStatus::Live, 5, 2, &[1]));

    let older = session_update(&mut marker, &state_with(SessionStatus::Live, 2, 5, &[1]));
    assert!(!older.replace);
    assert_eq!(older.older_messages.len(), 3);
    assert_eq!(older.first_message_index, 2);
    assert!(older.records.is_empty());

    // A connection loss and a new attach: whatever arrives next replaces everything,
    // even when it looks the same.
    session_update(&mut marker, &state_with(SessionStatus::Offline, 2, 5, &[1]));
    session_update(&mut marker, &state_with(SessionStatus::Loading, 2, 5, &[1]));
    let again = session_update(&mut marker, &state_with(SessionStatus::Live, 2, 5, &[1]));
    assert!(again.replace);
    assert_eq!((again.messages.len(), again.records.len()), (5, 1));
}

#[test]
fn backlog_resync_clears_content_then_replaces_even_with_reused_lengths_and_sequences() {
    let mut marker = SentMarker::new();
    let baseline = state_with(SessionStatus::Live, 0, 2, &[1, 2]);
    assert!(session_update(&mut marker, &baseline).replace);
    let mut resync = state_with(SessionStatus::Loading, 0, 0, &[]);
    resync.error = Some(remote_control_client::session::SessionError {
        code: remote_control_client::session::SESSION_DELIVERY_RESYNC.into(),
        message: "Reloading".into(),
    });
    let gap = session_update(&mut marker, &resync);
    assert!(gap.replace && gap.messages.is_empty() && gap.records.is_empty());
    assert!(gap.error.is_some());
    let mut latest = baseline;
    latest.messages[0] = message("replacement");
    let update = session_update(&mut marker, &latest);
    assert!(update.replace);
    assert!(update.messages.iter().eq(&latest.messages));
    assert_eq!(update.records.len(), 2);
}

#[test]
fn a_state_that_does_not_extend_what_was_sent_replaces() {
    let mut marker = SentMarker::new();
    session_update(
        &mut marker,
        &state_with(SessionStatus::Live, 0, 1, &[1, 2, 3]),
    );
    // Records shrank or changed identity.
    let shrunk = session_update(&mut marker, &state_with(SessionStatus::Live, 0, 1, &[1]));
    assert!(shrunk.replace);
    let changed = session_update(&mut marker, &state_with(SessionStatus::Live, 0, 1, &[7]));
    assert!(changed.replace);
    // The base moved forward.
    let moved = session_update(&mut marker, &state_with(SessionStatus::Live, 3, 4, &[7]));
    assert!(moved.replace);
}

// ---------------------------------------------------------------------------
// Callback bridges
// ---------------------------------------------------------------------------

#[tokio::test]
async fn the_device_key_is_created_once_stored_and_reused() {
    let store = FakeKeyStore::default();
    let bridge = KeyStoreBridge::new(store.boxed());
    let first = bridge.identity().await.unwrap();
    let again = bridge.identity().await.unwrap();
    assert_eq!(first.id, again.id);
    assert_eq!(store.state.lock().unwrap().identity_stores, 1);
    let stored = store.state.lock().unwrap().identity.clone().unwrap();
    assert_eq!(stored.len(), 48, "PKCS#8: header and seed");

    // A new process loads the same key.
    let restarted = KeyStoreBridge::new(store.boxed());
    assert_eq!(restarted.identity().await.unwrap().id, first.id);
    assert_eq!(store.state.lock().unwrap().identity_stores, 1);

    // Resetting deletes the key; the next identity is a new one.
    restarted.reset_identity().await.unwrap();
    assert_eq!(store.state.lock().unwrap().identity_deletes, 1);
    assert_ne!(restarted.identity().await.unwrap().id, first.id);
}

#[tokio::test]
async fn a_corrupt_stored_key_is_reported_not_replaced() {
    let store = FakeKeyStore::default();
    store.state.lock().unwrap().identity = Some(vec![1, 2, 3]);
    let bridge = KeyStoreBridge::new(store.boxed());
    let error = bridge.identity().await.unwrap_err();
    assert!(error.0.contains("stored device key"), "{error}");
    assert_eq!(store.state.lock().unwrap().identity, Some(vec![1, 2, 3]));
}

#[tokio::test]
async fn pins_round_trip_and_survive_a_failing_store() {
    let store = FakeKeyStore::default();
    let bridge = KeyStoreBridge::new(store.boxed());
    assert!(bridge.pinned_host("h1").await.is_none());
    bridge
        .pin(PinnedHost {
            host_id: "h1".into(),
            host_key: "key".into(),
            name: "Mac".into(),
            paired_at: 7,
        })
        .await;
    let stored = store.state.lock().unwrap().pins.get("h1").cloned().unwrap();
    assert_eq!((stored.host_key.as_str(), stored.paired_at_ms), ("key", 7));
    // A new process reads it back from the store.
    let restarted = KeyStoreBridge::new(store.boxed());
    assert_eq!(restarted.pinned_host("h1").await.unwrap().name, "Mac");
    restarted.unpair("h1").await;
    assert!(store.state.lock().unwrap().pins.is_empty());
    assert!(restarted.pinned_host("h1").await.is_none());

    // The store refusing a write does not lose the pin for this run.
    store.fail_pin_writes.store(true, Ordering::SeqCst);
    restarted
        .pin(PinnedHost {
            host_id: "h2".into(),
            host_key: "k2".into(),
            name: "Other".into(),
            paired_at: 1,
        })
        .await;
    assert!(store.state.lock().unwrap().pins.is_empty());
    assert_eq!(restarted.pinned_host("h2").await.unwrap().host_key, "k2");
}

struct PausedLoadStore {
    inner: FakeKeyStore,
    entered: tokio::sync::Notify,
    release: tokio::sync::Notify,
}

#[async_trait]
impl PlatformRemoteKeyStore for Arc<PausedLoadStore> {
    async fn load_identity(&self) -> Result<Option<Vec<u8>>, RemoteFfiError> {
        self.inner.load_identity().await
    }
    async fn store_identity(&self, key: Vec<u8>) -> Result<(), RemoteFfiError> {
        self.inner.store_identity(key).await
    }
    async fn delete_identity(&self) -> Result<(), RemoteFfiError> {
        self.inner.delete_identity().await
    }
    async fn load_pinned_host(
        &self,
        id: String,
    ) -> Result<Option<RemotePinnedHostFfi>, RemoteFfiError> {
        let result = self.inner.load_pinned_host(id).await;
        self.entered.notify_one();
        self.release.notified().await;
        result
    }
    async fn store_pinned_host(&self, host: RemotePinnedHostFfi) -> Result<(), RemoteFfiError> {
        self.inner.store_pinned_host(host).await
    }
    async fn delete_pinned_host(&self, id: String) -> Result<(), RemoteFfiError> {
        self.inner.delete_pinned_host(id).await
    }
}

#[tokio::test]
async fn forgotten_pin_cannot_be_recached_by_an_inflight_store_read() {
    let store = Arc::new(PausedLoadStore {
        inner: FakeKeyStore::default(),
        entered: tokio::sync::Notify::new(),
        release: tokio::sync::Notify::new(),
    });
    store
        .inner
        .store_pinned_host(RemotePinnedHostFfi {
            host_id: "a".into(),
            host_key: "key".into(),
            name: "Mac".into(),
            paired_at_ms: 1,
        })
        .await
        .unwrap();
    let bridge = Arc::new(KeyStoreBridge::new(Box::new(store.clone())));
    let reading = bridge.clone();
    let read = tokio::spawn(async move { reading.pinned_host("a").await });
    store.entered.notified().await;
    let forget = bridge.unpair("a");
    tokio::pin!(forget);
    assert_pending(forget.as_mut()).await;
    store.release.notify_one();
    assert!(read.await.unwrap().is_some());
    forget.await;
    assert!(bridge.coordinator.pins.lock().unwrap().get("a").is_none());
    assert!(store.inner.state.lock().unwrap().pins.get("a").is_none());
}

#[tokio::test]
async fn shared_store_bridges_observe_identity_reset_and_pin_replacement() {
    let store = FakeKeyStore::default();
    let coordinator = Arc::new(AccountCoordinator::default());
    let first = KeyStoreBridge::with_coordinator(store.boxed(), coordinator.clone());
    let second = KeyStoreBridge::with_coordinator(store.boxed(), coordinator);
    let old_identity = first.identity().await.unwrap().id;
    assert_eq!(second.identity().await.unwrap().id, old_identity);
    second.reset_identity().await.unwrap();
    assert_ne!(first.identity().await.unwrap().id, old_identity);
    first.pin(pin_for("a")).await;
    let mut newer = pin_for("a");
    newer.host_key = "new key".into();
    second.pin(newer).await;
    assert_eq!(first.pinned_host("a").await.unwrap().host_key, "new key");
}

#[test]
fn production_coordinator_matches_native_storage_domain() {
    let first = account_coordinator("account-a");
    let same = account_coordinator("account-a");
    let other = account_coordinator("account-b");
    assert!(Arc::ptr_eq(&first, &same));
    assert_eq!(
        Arc::ptr_eq(&first, &other),
        matches!(REMOTE_DEVICE_PLATFORM, DevicePlatform::Android)
    );
}

struct Tokens {
    calls: Arc<Mutex<Vec<bool>>>,
    fail: bool,
}

#[async_trait]
impl PlatformRemoteTokenProvider for Tokens {
    async fn id_token(&self, force_refresh: bool) -> Result<String, RemoteFfiError> {
        self.calls.lock().unwrap().push(force_refresh);
        if self.fail {
            Err(RemoteFfiError::Token {
                message: "signed out".into(),
            })
        } else {
            Ok("token-1".into())
        }
    }
}

#[tokio::test]
async fn the_token_provider_is_asked_with_the_refresh_flag() {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let bridge = TokenBridge {
        inner: Box::new(Tokens {
            calls: Arc::clone(&calls),
            fail: false,
        }),
    };
    assert_eq!(bridge.id_token(false).await.unwrap(), "token-1");
    assert_eq!(bridge.id_token(true).await.unwrap(), "token-1");
    assert_eq!(*calls.lock().unwrap(), vec![false, true]);

    let failing = TokenBridge {
        inner: Box::new(Tokens { calls, fail: true }),
    };
    let error = failing.id_token(false).await.unwrap_err();
    assert!(error.0.contains("signed out"), "{error}");
}

// ---------------------------------------------------------------------------
// A whole flow
// ---------------------------------------------------------------------------

struct Rig {
    client: RemoteControlCore,
    recorder: Arc<Recorder>,
    store: FakeKeyStore,
    host: Arc<FakeHost>,
}

fn rig() -> Rig {
    let clock = ManualClock::new(1_800_000_000_000);
    let rtdb = Arc::new(MemoryRtdb::with_clock(Arc::clone(&clock) as _));
    let host = FakeHost::start(
        Arc::clone(&rtdb) as _,
        Arc::clone(&clock) as _,
        FakePeerNetwork::new(),
        UID,
        IdentityKey::generate(),
    );
    host.configure(|config| {
        config.respond = Some(Arc::new(|method: &str, params: &Value| match method {
            "sessions.watch" => Some(Ok(json!({ "sessions": [{
                "session_id": "s1", "title": "Fix bug", "project_label": "app",
                "status": "running", "viewers": 0,
            }] }))),
            "session.attach" => Some(Ok(json!({ "mode": "snapshot", "epoch": if params["session_id"].as_str().is_some_and(|id| id.starts_with("team-approval:")) { "team" } else { "e1" } }))),
            "prompt.send" => Some(Ok(json!({ "turn_id": 7 }))),
            "models.list" => Some(Ok(json!({ "models": ["a", "b"], "current": "a" }))),
            _ => None,
        }));
    });
    let store = FakeKeyStore::default();
    let recorder = Arc::new(Recorder::default());
    let coordinator = Arc::new(AccountCoordinator::default());
    let parts = Parts {
        uid: UID.into(),
        rtdb: rtdb as _,
        keys: Arc::new(KeyStoreBridge::with_coordinator(
            store.boxed(),
            coordinator.clone(),
        )),
        coordinator,
        clock: clock as _,
        random: Arc::new(|| 0.0),
        // This fixture exercises the encrypted fallback; native WebRTC has its own adapter tests.
        peers: None,
        media_offer_handler: None,
        device_name: "Pixel".into(),
        app_version: "1.0".into(),
    };
    let client = RemoteControlCore::from_parts(parts, Arc::clone(&recorder) as _);
    Rig {
        client,
        recorder,
        store,
        host,
    }
}

fn requests_of(host: &FakeHost, method: &str) -> Vec<Value> {
    host.requests()
        .into_iter()
        .filter(|r| r.1 == method)
        .map(|r| r.2)
        .collect()
}

#[tokio::test(start_paused = true)]
async fn local_apps_wire_round_trip_and_rejects_invalid_launch() {
    const ID: &str = "a00000000000000000000000000000000";
    let rig = rig();
    assert!(matches!(
        rig.client.list_apps().await,
        Err(RemoteFfiError::NotConnected)
    ));
    rig.host.configure(|config| {
        config.respond = Some(Arc::new(|method, _| match method {
            "apps.list" => Some(Ok(json!({"apps": [{
                "app_id": ID, "name": "Shared", "summary": "Desktop app", "revision": 3,
                "phase": "running", "background": true, "execution_host": "desktop", "remote_enabled": true
            }]}))),
            "apps.open" => Some(Ok(json!({
                "app_id": ID, "revision": 3,
                "url": "https://a00000000000000000000000000000000-0123456789abcdef0123.example.com/__lingxi_remote_bootstrap#xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
                "expires_at": 1800000001000u64
            }))),
            _ => None,
        }));
    });
    rig.host.publish_presence().await;
    rig.client.connect(rig.host.host_id.clone()).await.unwrap();
    until("pairing", || {
        rig.recorder
            .states()
            .iter()
            .any(|s| s.phase == RemoteConnectionPhaseFfi::Pairing)
    })
    .await;
    rig.host.approve(&rig.host.conns()[0].conn_id).await;
    until("ready", || {
        rig.recorder
            .states()
            .iter()
            .any(|s| s.phase == RemoteConnectionPhaseFfi::Ready)
    })
    .await;

    let apps = rig.client.list_apps().await.unwrap();
    assert_eq!(apps.len(), 1);
    assert_eq!(
        (
            &apps[0].app_id,
            &apps[0].name,
            &apps[0].summary,
            apps[0].revision,
            &apps[0].phase,
            apps[0].background,
            &apps[0].execution_host,
            apps[0].remote_enabled
        ),
        (
            &ID.to_owned(),
            &"Shared".to_owned(),
            &"Desktop app".to_owned(),
            3,
            &"running".to_owned(),
            true,
            &"desktop".to_owned(),
            true
        )
    );
    let ticket = rig.client.open_app(ID.into()).await.unwrap();
    assert_eq!(
        (ticket.app_id.as_str(), ticket.revision, ticket.expires_at),
        (ID, 3, 1800000001000)
    );
    assert!(ticket.url.starts_with("https://"));
    assert_eq!(
        requests_of(&rig.host, "apps.open"),
        vec![json!({"app_id": ID})]
    );

    rig.host.configure(|config| config.respond = Some(Arc::new(|method, _| match method {
        "apps.open" => Some(Ok(json!({"app_id": ID, "revision": 3, "url": "http://example.com/#bad", "expires_at": 1800000001000u64}))),
        _ => None,
    })));
    assert!(matches!(
        rig.client.open_app(ID.into()).await,
        Err(RemoteFfiError::Rpc { .. })
    ));
    rig.client.disconnect().await;
    assert!(matches!(
        rig.client.open_app(ID.into()).await,
        Err(RemoteFfiError::NotConnected)
    ));
}

#[tokio::test(start_paused = true)]
async fn hosts_are_listed_and_watched_with_their_online_state() {
    let rig = rig();
    assert!(rig.client.list_hosts().await.unwrap().is_empty());

    rig.host.publish_presence().await;
    let listed = rig.client.list_hosts().await.unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].host_id, rig.host.host_id);
    assert_eq!(listed[0].name, "Studio Mac");
    assert!(listed[0].online);
    assert!(!listed[0].paired);

    rig.client.watch_hosts().await;
    until("the host list", || rig.recorder.last_hosts().is_some()).await;
    let first = rig.recorder.last_hosts().unwrap();
    assert_eq!(first.len(), 1);
    assert!(first[0].online);

    rig.client.stop_watching_hosts().await;
    assert!(rig
        .recorder
        .all()
        .iter()
        .all(|s| !matches!(s, Seen::HostsFailed(_))));
}

#[tokio::test(start_paused = true)]
async fn host_watch_waits_for_the_initial_snapshot_and_recovers_after_timeout() {
    use remote_control_client::device::MemoryViewerKeys;
    use remote_control_client::rtdb::{
        ListenControl, Listener, RtdbError, RtdbEvent, RtdbEventKind,
    };

    struct PendingDatabase(Mutex<Option<mpsc::UnboundedReceiver<ListenItem>>>);
    struct Control;
    impl ListenControl for Control {
        fn close(&self) {}
        fn reconnect(&self) {}
    }
    #[async_trait]
    impl Rtdb for PendingDatabase {
        async fn get(&self, _: &str) -> Result<Value, RtdbError> {
            unreachable!()
        }
        async fn put(&self, _: &str, _: &Value) -> Result<(), RtdbError> {
            unreachable!()
        }
        async fn patch(
            &self,
            _: &str,
            _: &serde_json::Map<String, Value>,
        ) -> Result<(), RtdbError> {
            unreachable!()
        }
        async fn remove(&self, _: &str) -> Result<(), RtdbError> {
            unreachable!()
        }
        fn listen(&self, _: &str) -> Listener {
            Listener::new(self.0.lock().unwrap().take().unwrap(), Arc::new(Control))
        }
    }
    let (input, input_rx) = mpsc::unbounded_channel();
    let (out, mut received) = mpsc::unbounded_channel();
    let task = tokio::spawn(watch_hosts_task(
        UID.into(),
        Arc::new(PendingDatabase(Mutex::new(Some(input_rx)))),
        MemoryViewerKeys::new(),
        ManualClock::new(1_800_000_000_000),
        out,
    ));
    for _ in 0..30 {
        tokio::task::yield_now().await;
    }
    assert!(
        matches!(received.try_recv(), Err(mpsc::error::TryRecvError::Empty)),
        "no empty list before the server responds"
    );
    input
        .send(ListenItem::Event(RtdbEvent {
            kind: RtdbEventKind::Patch,
            path: "/partial".into(),
            data: json!({}),
        }))
        .unwrap();
    for _ in 0..30 {
        tokio::task::yield_now().await;
    }
    assert!(matches!(
        received.try_recv(),
        Err(mpsc::error::TryRecvError::Empty)
    ));
    tokio::time::advance(Duration::from_secs(20)).await;
    for _ in 0..30 {
        tokio::task::yield_now().await;
    }
    assert!(
        matches!(received.try_recv(), Ok(Out::HostsFailed(_))),
        "a delayed first snapshot should offer a retry"
    );
    input
        .send(ListenItem::Event(RtdbEvent {
            kind: RtdbEventKind::Put,
            path: "/".into(),
            data: json!({}),
        }))
        .unwrap();
    for _ in 0..30 {
        tokio::task::yield_now().await;
    }
    assert!(
        matches!(received.try_recv(), Ok(Out::Hosts(hosts)) if hosts.is_empty()),
        "a later real snapshot clears the error"
    );
    drop(input);
    for _ in 0..30 {
        tokio::task::yield_now().await;
    }
    assert!(matches!(received.try_recv(), Ok(Out::HostsFailed(_))));
    task.await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn active_client_can_be_freed_on_a_foreign_thread() {
    let rig = rig();
    rig.host.publish_presence().await;
    rig.client.connect(rig.host.host_id.clone()).await.unwrap();
    until("pairing", || !rig.host.conns().is_empty()).await;
    let conn_id = rig.host.conns()[0].conn_id.clone();
    rig.host.approve(&conn_id).await;
    until("ready", || {
        rig.client
            .connection_state()
            .is_some_and(|state| state.phase == RemoteConnectionPhaseFfi::Ready)
    })
    .await;
    rig.client.attach_session("s1".into()).await.unwrap();
    until("attach", || {
        !requests_of(&rig.host, "session.attach").is_empty()
    })
    .await;

    // Mirrors Swift deinit / JVM finalization: no Tokio runtime on this thread.
    let client = rig.client;
    std::thread::spawn(move || {
        assert!(tokio::runtime::Handle::try_current().is_err());
        drop(client);
    })
    .join()
    .expect("foreign finalization must not panic");
}

#[tokio::test(start_paused = true)]
async fn pairing_attach_prompt_and_commands_over_the_tunnel() {
    let rig = rig();
    let client = &rig.client;
    rig.host.publish_presence().await;
    let host_id = rig.host.host_id.clone();

    // Nothing is connected yet.
    assert_eq!(
        client.attach_session("s1".into()).await,
        Err(RemoteFfiError::NotConnected)
    );
    assert!(client.connection_state().is_none());

    client.connect(host_id.clone()).await.unwrap();
    until("the pairing code", || {
        rig.recorder
            .states()
            .iter()
            .any(|s| s.phase == RemoteConnectionPhaseFfi::Pairing)
    })
    .await;
    let pairing = rig
        .recorder
        .states()
        .into_iter()
        .find(|s| s.phase == RemoteConnectionPhaseFfi::Pairing)
        .unwrap();
    assert_eq!(pairing.host_id, host_id);
    assert_eq!(pairing.pairing_code.as_deref().map(str::len), Some(6));
    assert!(
        rig.store.state.lock().unwrap().pins.is_empty(),
        "not pinned before approval"
    );

    let conn_id = rig.host.conns()[0].conn_id.clone();
    rig.host.approve(&conn_id).await;
    until("ready", || {
        rig.recorder
            .states()
            .iter()
            .any(|s| s.phase == RemoteConnectionPhaseFfi::Ready)
    })
    .await;
    let ready = rig
        .recorder
        .states()
        .into_iter()
        .find(|s| s.phase == RemoteConnectionPhaseFfi::Ready)
        .unwrap();
    assert_eq!(
        ready.transport,
        Some(RemoteTransportFfi::Tunnel),
        "this fixture forces the encrypted fallback"
    );
    assert_eq!(
        ready.host.as_ref().map(|h| h.name.as_str()),
        Some("Studio Mac")
    );
    assert_eq!(rig.store.state.lock().unwrap().pins.len(), 1);
    assert_eq!(rig.store.state.lock().unwrap().identity_stores, 1);
    assert_eq!(
        client.connection_state().map(|s| s.phase),
        Some(RemoteConnectionPhaseFfi::Ready)
    );
    // The device identity the offer carried is the one the key store persisted.
    let pinned = rig
        .store
        .state
        .lock()
        .unwrap()
        .pins
        .values()
        .next()
        .cloned()
        .unwrap();
    assert_eq!(pinned.host_key, rig.host.host_key_b64u());

    // The session list arrives by itself once ready.
    until("the session list", || {
        rig.recorder
            .all()
            .iter()
            .any(|s| matches!(s, Seen::Sessions(h, list) if *h == host_id && list.len() == 1))
    })
    .await;
    let sessions = client.sessions().unwrap();
    assert_eq!(sessions[0].title, "Fix bug");
    assert_eq!(sessions[0].status, RemoteSessionStatusFfi::Running);

    // A stale UI cannot silently lose a draft before its mode is confirmed.
    assert!(matches!(
        client.send_prompt("s1".into(), "keep this draft".into(), vec![]).await,
        Err(RemoteFfiError::Rpc { code, .. }) if code == "closed"
    ));
    assert!(matches!(
        client.list_files("s1".into()).await,
        Err(RemoteFfiError::Rpc { code, .. }) if code == "closed"
    ));
    assert!(requests_of(&rig.host, "prompt.send").is_empty());
    assert!(requests_of(&rig.host, "file.list").is_empty());

    // Attach: the first update is the empty loading state, then the snapshot replaces.
    client.attach_session("s1".into()).await.unwrap();
    until("the attach", || {
        !requests_of(&rig.host, "session.attach").is_empty()
    })
    .await;
    assert_eq!(
        requests_of(&rig.host, "session.attach")[0],
        json!({ "session_id": "s1", "preview": true })
    );
    for part in [
        json!({ "phase": "begin", "session_id": "s1", "epoch": "e1", "first_message_index": 0, "session_mode": "code" }),
        json!({ "phase": "messages", "session_id": "s1", "messages": [{ "role": "user", "blocks": [] }] }),
        json!({ "phase": "records", "session_id": "s1", "records": [
            { "seq": 1, "record": { "type": "prompt", "turn_id": 1, "text": "hi",
                "images": [{ "ref": "s1:p:1:0", "media_type": "image/png" }],
                "origin": "device", "device_name": "Pixel" } },
            { "seq": 2, "record": { "type": "event", "event": { "type": "hologram" } } },
        ] }),
        json!({ "phase": "end", "session_id": "s1", "cursor": { "epoch": "e1", "seq": 2 },
               "pending": {}, "turn": { "running": false } }),
    ] {
        rig.host.notify(&conn_id, "session.snapshot", part).await;
    }
    until("the live snapshot", || {
        rig.recorder
            .session_updates()
            .iter()
            .any(|u| u.phase == RemoteSessionPhaseFfi::Live && u.replace)
    })
    .await;
    let snapshot = rig
        .recorder
        .session_updates()
        .into_iter()
        .find(|u| u.replace)
        .unwrap();
    assert_eq!(snapshot.messages.len(), 1);
    assert_eq!(snapshot.records.len(), 2);
    assert!(matches!(
        &snapshot.records[0].record,
        RemoteRecordFfi::Prompt { origin: RemotePromptOriginFfi::Device, images, .. } if images.len() == 1
    ));
    assert_eq!(
        snapshot.records[1].record,
        RemoteRecordFfi::Unsupported {
            type_name: "hologram".into()
        }
    );

    // Once the mode is confirmed, ordinary conversations can prepare files.
    let prepared = client
        .prepare_file(
            "s1".into(),
            concat!(env!("CARGO_MANIFEST_DIR"), "/Cargo.toml").into(),
            "Cargo.toml".into(),
        )
        .await
        .unwrap();
    assert_eq!(prepared.session_id, "s1");
    assert!(matches!(
        client.fetch_image("s1".into(), "s2:m:0:0".into()).await,
        Err(RemoteFfiError::Rpc { code, .. }) if code == "forbidden"
    ));
    assert!(requests_of(&rig.host, "image.get").is_empty());

    // A prompt with an image reaches the desktop as base64 and shows as outgoing.
    client
        .send_prompt(
            "s1".into(),
            "look".into(),
            vec![RemotePromptImageFfi {
                media_type: "image/png".into(),
                bytes: vec![1, 2, 3, 4],
            }],
        )
        .await
        .unwrap();
    until("the prompt", || {
        !requests_of(&rig.host, "prompt.send").is_empty()
    })
    .await;
    let sent = &requests_of(&rig.host, "prompt.send")[0];
    assert_eq!(sent["session_id"], "s1");
    assert_eq!(sent["text"], "look");
    assert_eq!(
        sent["images"][0],
        json!({ "media_type": "image/png", "base64": "AQIDBA==" })
    );
    until("the outgoing prompt", || {
        rig.recorder
            .session_updates()
            .iter()
            .any(|u| u.outgoing.iter().any(|p| p.turn_id == Some(7)))
    })
    .await;
    let outgoing = rig
        .recorder
        .session_updates()
        .into_iter()
        .rev()
        .find_map(|u| u.outgoing.into_iter().next())
        .unwrap();
    assert_eq!(outgoing.status, RemoteOutgoingStatusFfi::Sending);
    assert_eq!(outgoing.text, "look");

    // A live record is a one-record delta carrying the UniFFI ClientEvent.
    rig.host
        .notify(
            &conn_id,
            "session.event",
            json!({ "session_id": "s1", "seq": 3,
                "record": { "type": "event", "event": { "type": "turn_started", "turn_id": 4 } } }),
        )
        .await;
    until("the live record", || {
        rig.recorder
            .session_updates()
            .iter()
            .any(|u| !u.replace && u.records.iter().any(|r| r.seq == 3))
    })
    .await;
    let live = rig
        .recorder
        .session_updates()
        .into_iter()
        .find(|u| u.records.iter().any(|r| r.seq == 3))
        .unwrap();
    assert_eq!(live.records.len(), 1);
    assert!(matches!(
        live.records[0].record,
        RemoteRecordFfi::Event {
            event: ClientEvent::TurnStarted { .. },
            ..
        }
    ));
    assert!(live.turn.running);

    // A stale idle composer keeps its image if the turn began before admission.
    let image = RemotePromptImageFfi {
        media_type: "image/png".into(),
        bytes: vec![9],
    };
    assert!(matches!(
        client.send_prompt("s1".into(), "more".into(), vec![image.clone()]).await,
        Err(RemoteFfiError::Rpc { code, .. }) if code == "forbidden"
    ));
    assert_eq!(image.bytes, vec![9]);
    assert_eq!(requests_of(&rig.host, "prompt.send").len(), 1);
    client
        .send_prompt("s1".into(), "more".into(), vec![])
        .await
        .unwrap();
    let second = requests_of(&rig.host, "prompt.send")[1].clone();
    assert_eq!(second["text"], "more");
    assert!(second.get("images").is_none());

    // The other commands.
    client.cancel_turn("s1".into()).await.unwrap();
    client
        .respond_permission("s1".into(), 9, true)
        .await
        .unwrap();
    client
        .answer_question(
            "s1".into(),
            10,
            HashMap::from([("Which?".to_owned(), "A".to_owned())]),
        )
        .await
        .unwrap();
    client.cancel_question("s1".into(), 11).await.unwrap();
    client.set_model("s1".into(), "b".into()).await.unwrap();
    client
        .set_reasoning("s1".into(), ReasoningSelectionDto::Disabled)
        .await
        .unwrap();
    client
        .set_permission_mode("s1".into(), RemotePermissionModeFfi::Auto)
        .await
        .unwrap();
    client
        .set_session_foreground("s1".into(), false)
        .await
        .unwrap();
    assert_eq!(requests_of(&rig.host, "turn.cancel")[0]["turn_id"], 4);
    assert_eq!(
        requests_of(&rig.host, "permission.respond")[0]["request_id"],
        9
    );
    assert_eq!(
        requests_of(&rig.host, "question.answer")[0]["answers"],
        json!({ "Which?": "A" })
    );
    assert_eq!(
        requests_of(&rig.host, "question.cancel")[0]["request_id"],
        11
    );
    assert_eq!(
        requests_of(&rig.host, "controls.set_model")[0]["model"],
        "b"
    );
    assert_eq!(
        requests_of(&rig.host, "controls.set_reasoning")[0]["selection"],
        json!({ "type": "disabled" })
    );
    assert_eq!(
        requests_of(&rig.host, "controls.set_permission_mode")[0]["mode"],
        "auto"
    );
    let models = client.list_models().await.unwrap();
    assert_eq!((models.models.len(), models.current.as_str()), (2, "a"));

    // A conflicting lifecycle event blocks each prompt API and surfaces a
    // failure to the UI instead of acknowledging a prompt never sent.
    rig.host.notify(&conn_id, "session.event", json!({ "session_id": "s1", "seq": 4,
        "record": { "type": "event", "event": { "type": "session_started", "session_id": "s1", "mode": "chat" } } })).await;
    until("the conflicting mode", || {
        rig.recorder
            .session_updates()
            .iter()
            .any(|u| u.phase == RemoteSessionPhaseFfi::Error)
    })
    .await;
    let calls_before = requests_of(&rig.host, "prompt.send").len();
    assert!(
        matches!(client.send_prompt("s1".into(), "preserve me".into(), vec![]).await,
        Err(RemoteFfiError::Rpc { code, .. }) if code == "closed")
    );
    assert!(
        matches!(client.send_prompt_with_files("s1".into(), "and files".into(), vec![], vec!["receipt".into()]).await,
        Err(RemoteFfiError::Rpc { code, .. }) if code == "closed")
    );
    assert!(
        matches!(client.retry_prompt("s1".into(), "id".into()).await,
        Err(RemoteFfiError::Rpc { code, .. }) if code == "closed")
    );
    assert!(matches!(
        client.list_files("s1".into()).await,
        Err(RemoteFfiError::Rpc { code, .. }) if code == "closed"
    ));
    assert_eq!(requests_of(&rig.host, "prompt.send").len(), calls_before);

    // Team owner approvals use a reserved capability without a conversation
    // mode. The actual FFI update carries the pending permission and only its
    // allow-once/deny response is admitted.
    let approval = "team-approval:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef";
    client.attach_session(approval.into()).await.unwrap();
    until("the team attach", || {
        requests_of(&rig.host, "session.attach")
            .iter()
            .any(|p| p["session_id"] == approval)
    })
    .await;
    rig.host.notify(&conn_id, "session.snapshot", json!({"phase":"begin", "session_id":approval, "epoch":"team", "first_message_index":0})).await;
    rig.host.notify(&conn_id, "session.snapshot", json!({"phase":"end", "session_id":approval,
        "cursor":{"epoch":"team", "seq":0}, "pending":{"permissions":[{"request_id":1, "suppress_always_allow_rule":true,
        "kind":{"type":"tool_use_confirm", "tool_name":"Bash", "tool_input_json":"{}", "default_allow":false}}],
        "questions":[], "computer_access":[]}, "turn":{"running":false}})).await;
    until("the team permission", || {
        rig.recorder.session_updates().iter().any(|u| {
            u.session_id == approval
                && u.phase == RemoteSessionPhaseFfi::Live
                && u.session_mode.is_none()
                && u.pending.permissions.len() == 1
        })
    })
    .await;
    client
        .respond_permission(approval.into(), 1, true)
        .await
        .unwrap();
    assert!(requests_of(&rig.host, "permission.respond")
        .iter()
        .any(|p| p["session_id"] == approval && p["decision"]["type"] == "allow_once"));
    assert!(matches!(
        client.respond_permission(approval.into(), 1, false).await,
        Err(RemoteFfiError::Rpc { code, .. }) if code == "closed"
    ));
    assert_eq!(
        requests_of(&rig.host, "permission.respond")
            .iter()
            .filter(|p| p["session_id"] == approval)
            .count(),
        1
    );
    assert!(
        matches!(client.send_prompt(approval.into(), "forbidden".into(), vec![]).await,
        Err(RemoteFfiError::Rpc { code, .. }) if code == "closed")
    );
    assert!(
        matches!(client.set_model(approval.into(), "forbidden".into()).await,
        Err(RemoteFfiError::Rpc { code, .. }) if code == "closed")
    );
    let approval_file = RemoteFileFfi {
        session_id: approval.into(),
        ..prepared
    };
    assert!(matches!(
        client.prepare_file(approval.into(), "unused".into(), "unused".into()).await,
        Err(RemoteFfiError::Rpc { code, .. }) if code == "closed"
    ));
    assert!(matches!(
        client.list_files(approval.into()).await,
        Err(RemoteFfiError::Rpc { code, .. }) if code == "closed"
    ));
    assert!(matches!(
        client.upload_file(approval_file.clone(), "unused".into()).await,
        Err(RemoteFfiError::Rpc { code, .. }) if code == "closed"
    ));
    assert!(matches!(
        client.download_file(approval_file, "unused".into()).await,
        Err(RemoteFfiError::Rpc { code, .. }) if code == "closed"
    ));
    assert!(requests_of(&rig.host, "file.list").is_empty());
    client.detach_session(approval.into()).await.unwrap();

    // Detaching tells the desktop; the position is kept.
    client.detach_session("s1".into()).await.unwrap();
    until("the detach", || {
        requests_of(&rig.host, "session.detach")
            .iter()
            .any(|p| p["session_id"] == "s1")
    })
    .await;

    // Disconnecting ends it and says so.
    client.disconnect().await;
    until("idle", || {
        rig.recorder
            .states()
            .last()
            .is_some_and(|s| s.phase == RemoteConnectionPhaseFfi::Idle)
    })
    .await;
    assert!(client.connection_state().is_none());
    assert_eq!(
        client.cancel_turn("s1".into()).await,
        Err(RemoteFfiError::NotConnected)
    );
}

#[tokio::test(start_paused = true)]
async fn an_approved_device_reconnects_without_pairing_and_forgetting_unpairs() {
    let rig = rig();
    rig.host.publish_presence().await;
    let host_id = rig.host.host_id.clone();

    // Pair once.
    rig.client.connect(host_id.clone()).await.unwrap();
    until("pairing", || {
        rig.recorder
            .states()
            .iter()
            .any(|s| s.phase == RemoteConnectionPhaseFfi::Pairing)
    })
    .await;
    let conn_id = rig.host.conns()[0].conn_id.clone();
    rig.host.approve(&conn_id).await;
    until("ready", || {
        rig.recorder
            .states()
            .iter()
            .any(|s| s.phase == RemoteConnectionPhaseFfi::Ready)
    })
    .await;
    rig.client.disconnect().await;

    // Dialling again skips pairing.
    let before = rig.recorder.states().len();
    rig.client.connect(host_id.clone()).await.unwrap();
    until("ready again", || {
        rig.recorder.states()[before..]
            .iter()
            .any(|s| s.phase == RemoteConnectionPhaseFfi::Ready)
    })
    .await;
    assert!(rig.recorder.states()[before..]
        .iter()
        .all(|s| s.phase != RemoteConnectionPhaseFfi::Pairing));
    assert!(rig.client.list_hosts().await.unwrap()[0].paired);

    // Forgetting disconnects and drops the pin.
    rig.client.forget_host(host_id.clone()).await;
    assert!(rig.client.connection_state().is_none());
    assert!(rig.store.state.lock().unwrap().pins.is_empty());
    assert!(!rig.client.list_hosts().await.unwrap()[0].paired);

    // Repairing makes a new device key and dials again.
    let stores = rig.store.state.lock().unwrap().identity_stores;
    rig.client.repair_host(host_id).await.unwrap();
    assert_eq!(rig.store.state.lock().unwrap().identity_deletes, 1);
    until("a new device key", || {
        rig.store.state.lock().unwrap().identity_stores > stores
    })
    .await;
    assert!(rig.client.connection_state().is_some());
}

#[tokio::test(start_paused = true)]
async fn bots_calls_without_a_connection_say_so_and_empty_arguments_are_refused() {
    let rig = rig();
    let client = &rig.client;
    assert_eq!(client.bots_state(), RemoteBotsStateFfi::Unknown);
    assert_eq!(
        client.bot_threads_state("b1".into()),
        RemoteBotThreadsStateFfi::default()
    );
    assert_eq!(
        client.activate_bot_threads("b1".into()).await,
        Err(RemoteFfiError::NotConnected)
    );
    assert_eq!(
        client.create_bot_thread("b1".into()).await,
        Err(RemoteFfiError::NotConnected)
    );
    assert_eq!(
        client
            .create_bot_thread_in_folder("b1".into(), "w1".into())
            .await,
        Err(RemoteFfiError::NotConnected)
    );
    assert_eq!(
        client.bot_workspaces("b1".into()).await,
        Err(RemoteFfiError::NotConnected)
    );
    assert_eq!(
        client
            .add_bot_workspace("b1".into(), "/p".into(), RemoteBotWorkspaceModeFfi::Read)
            .await,
        Err(RemoteFfiError::NotConnected)
    );
    assert_eq!(
        client
            .set_bot_workspace_mode("b1".into(), "w1".into(), RemoteBotWorkspaceModeFfi::Write)
            .await,
        Err(RemoteFfiError::NotConnected)
    );
    assert_eq!(
        client.remove_bot_workspace("b1".into(), "w1".into()).await,
        Err(RemoteFfiError::NotConnected)
    );
    assert_eq!(
        client
            .decide_bot_workspace_request(
                "b1".into(),
                "r1".into(),
                RemoteBotWorkspaceDecisionFfi::Deny
            )
            .await,
        Err(RemoteFfiError::NotConnected)
    );
    client.deactivate_bot_threads("b1".into());
    assert_eq!(client.bot_of_thread("t1".into()), None);
    assert_eq!(client.prompt_origin_bot_name("s1".into(), 1), None);
    assert!(matches!(
        client.activate_bot_threads(String::new()).await,
        Err(RemoteFfiError::InvalidArgument { .. })
    ));
    assert!(matches!(
        client.create_bot_thread(String::new()).await,
        Err(RemoteFfiError::InvalidArgument { .. })
    ));
    // Whatever names a Bot, a folder, a project or a request is not empty.
    assert!(matches!(
        client
            .create_bot_thread_in_folder(String::new(), "w1".into())
            .await,
        Err(RemoteFfiError::InvalidArgument { .. })
    ));
    assert!(matches!(
        client
            .create_bot_thread_in_folder("b1".into(), String::new())
            .await,
        Err(RemoteFfiError::InvalidArgument { .. })
    ));
    assert!(matches!(
        client.bot_workspaces(String::new()).await,
        Err(RemoteFfiError::InvalidArgument { .. })
    ));
    assert!(matches!(
        client
            .add_bot_workspace("b1".into(), String::new(), RemoteBotWorkspaceModeFfi::Read)
            .await,
        Err(RemoteFfiError::InvalidArgument { .. })
    ));
    assert!(matches!(
        client
            .set_bot_workspace_mode("b1".into(), String::new(), RemoteBotWorkspaceModeFfi::Read)
            .await,
        Err(RemoteFfiError::InvalidArgument { .. })
    ));
    assert!(matches!(
        client
            .remove_bot_workspace(String::new(), "w1".into())
            .await,
        Err(RemoteFfiError::InvalidArgument { .. })
    ));
    assert!(matches!(
        client
            .decide_bot_workspace_request(
                "b1".into(),
                String::new(),
                RemoteBotWorkspaceDecisionFfi::Approve
            )
            .await,
        Err(RemoteFfiError::InvalidArgument { .. })
    ));
    // The listener may be set and cleared at any time.
    client.set_bots_listener(Some(Box::new(BotsRecorder::default())));
    client.set_bots_listener(None);
}

#[tokio::test(start_paused = true)]
async fn bots_their_chats_and_the_bot_of_a_prompt_over_the_tunnel() {
    let rig = rig();
    let client = &rig.client;
    let heard = BotsRecorder::default();
    rig.host.configure(|config| {
        config.respond = Some(Arc::new(|method: &str, params: &Value| match method {
            "sessions.watch" => Some(Ok(json!({ "sessions": [] }))),
            "session.attach" => Some(Ok(json!({ "mode": "snapshot", "epoch": "e1" }))),
            "bots.watch" => Some(Ok(json!({ "bots": [
                { "bot_id": "b1", "name": "Researcher", "description": "Reads the web",
                  "status": "idle", "waiting_threads": 0 },
                { "bot_id": "b2", "name": "Writer", "description": "",
                  "status": "requires_action", "waiting_threads": 1,
                  "last_activity_at": 1_790_000_000_000_u64, "pending_workspace_requests": 2 },
            ] }))),
            "bot.threads.list" => Some(Ok(json!({ "sessions": [{
                "session_id": "t1", "title": "Reading list", "project_label": "Researcher",
                "status": "idle", "viewers": 0, "bot_id": params["bot_id"],
            }] }))),
            "bot.thread.create" => Some(Ok(json!({ "session_id": "t2" }))),
            "bot.workspaces.list" | "bot.workspace.add" | "bot.workspace.set_mode"
            | "bot.workspace.remove" | "bot.workspace.request.decide" => Some(Ok(json!({
                "workspaces": [{ "workspace_id": "w1", "label": "Notes\nof mine",
                                 "path": "/Users/me/notes", "mode": "read" }],
                "projects": [{ "path": "/Users/me/site", "label": "site" }],
                "requests": [{ "request_id": "r1", "path": "/Users/me/data", "mode": "write",
                               "reason": "to read the export", "created_at": 1_790_000_000_001_u64 }],
            }))),
            _ => None,
        }));
    });
    client.set_bots_listener(Some(Box::new(heard.clone())));
    rig.host.publish_presence().await;
    let host_id = rig.host.host_id.clone();
    client.connect(host_id.clone()).await.unwrap();
    until("the pairing code", || {
        rig.recorder
            .states()
            .iter()
            .any(|s| s.phase == RemoteConnectionPhaseFfi::Pairing)
    })
    .await;
    let conn_id = rig.host.conns()[0].conn_id.clone();
    rig.host.approve(&conn_id).await;

    // The Bots arrive by themselves once ready, and the desktop was told that this viewer knows them.
    until("the Bots", || {
        heard.all().iter().any(|seen| {
            matches!(seen, SeenBots::Bots(h, RemoteBotsStateFfi::Bots { bots })
                if *h == host_id && bots.len() == 2)
        })
    })
    .await;
    assert_eq!(
        requests_of(&rig.host, "initialize")[0]["app"]["features"],
        json!(["bots"])
    );
    let RemoteBotsStateFfi::Bots { bots: listed } = client.bots_state() else {
        panic!("the Bots are not held");
    };
    assert_eq!(
        listed
            .iter()
            .map(|bot| bot.bot_id.as_str())
            .collect::<Vec<_>>(),
        ["b1", "b2"]
    );
    assert_eq!(listed[0].last_activity_at_ms, None);
    assert_eq!(listed[0].pending_workspace_requests, 0);
    assert_eq!(listed[1].pending_workspace_requests, 2);
    assert_eq!(listed[1].status, RemoteBotStatusFfi::RequiresAction);
    assert_eq!(
        (listed[1].waiting_threads, listed[1].last_activity_at_ms),
        (1, Some(1_790_000_000_000))
    );

    // A Bot's chats are listed when a screen shows them.
    assert!(requests_of(&rig.host, "bot.threads.list").is_empty());
    assert_eq!(
        client.bot_threads_state("b1".into()),
        RemoteBotThreadsStateFfi::default()
    );
    client.activate_bot_threads("b1".into()).await.unwrap();
    until("the chats of b1", || {
        heard.all().iter().any(|seen| {
            matches!(seen, SeenBots::Threads(h, bot, state)
                if *h == host_id && bot == "b1" && state.threads.is_some())
        })
    })
    .await;
    assert_eq!(
        requests_of(&rig.host, "bot.threads.list"),
        [json!({ "bot_id": "b1" })]
    );
    let chats = client.bot_threads_state("b1".into()).threads.unwrap();
    assert_eq!(
        chats
            .iter()
            .map(|chat| (chat.session_id.as_str(), chat.title.as_str()))
            .collect::<Vec<_>>(),
        [("t1", "Reading list")]
    );
    assert_eq!(client.bot_of_thread("t1".into()).as_deref(), Some("b1"));
    assert_eq!(client.bot_of_thread("t9".into()), None);

    // A new chat is asked for with a fresh request id, and its Bot is remembered.
    assert_eq!(client.create_bot_thread("b2".into()).await.unwrap(), "t2");
    assert_eq!(client.bot_of_thread("t2".into()).as_deref(), Some("b2"));
    let created = &requests_of(&rig.host, "bot.thread.create")[0];
    assert_eq!(created["bot_id"], "b2");
    assert!(!created["client_request_id"].as_str().unwrap().is_empty());
    assert!(
        created.get("workspace_id").is_none(),
        "no folder named: the Bot's own"
    );

    // A chat in one of the Bot's folders names the folder.
    assert_eq!(
        client
            .create_bot_thread_in_folder("b2".into(), "w1".into())
            .await
            .unwrap(),
        "t2"
    );
    assert_eq!(
        requests_of(&rig.host, "bot.thread.create")[1]["workspace_id"],
        "w1"
    );

    // The folders of a Bot, and each change of them, answer with the folders as they are then.
    let folders = client.bot_workspaces("b2".into()).await.unwrap();
    assert_eq!(
        folders,
        RemoteBotWorkspacesFfi {
            workspaces: vec![RemoteBotWorkspaceFfi {
                workspace_id: "w1".into(),
                label: "Notes of mine".into(),
                path: "/Users/me/notes".into(),
                mode: RemoteBotWorkspaceModeFfi::Read,
            }],
            projects: vec![RemoteBotProjectFfi {
                path: "/Users/me/site".into(),
                label: "site".into(),
            }],
            requests: vec![RemoteBotWorkspaceRequestFfi {
                request_id: "r1".into(),
                path: "/Users/me/data".into(),
                mode: RemoteBotWorkspaceModeFfi::Write,
                reason: "to read the export".into(),
                created_at_ms: 1_790_000_000_001,
            }],
        },
        "cleaned for one line, and in the shapes of the app"
    );
    assert_eq!(
        requests_of(&rig.host, "bot.workspaces.list"),
        [json!({ "bot_id": "b2" })]
    );
    assert_eq!(
        client
            .add_bot_workspace(
                "b2".into(),
                "/Users/me/site".into(),
                RemoteBotWorkspaceModeFfi::Write
            )
            .await
            .unwrap(),
        folders
    );
    assert_eq!(
        requests_of(&rig.host, "bot.workspace.add"),
        [json!({ "bot_id": "b2", "path": "/Users/me/site", "mode": "write" })]
    );
    client
        .set_bot_workspace_mode("b2".into(), "w1".into(), RemoteBotWorkspaceModeFfi::Write)
        .await
        .unwrap();
    assert_eq!(
        requests_of(&rig.host, "bot.workspace.set_mode"),
        [json!({ "bot_id": "b2", "workspace_id": "w1", "mode": "write" })]
    );
    client
        .remove_bot_workspace("b2".into(), "w1".into())
        .await
        .unwrap();
    assert_eq!(
        requests_of(&rig.host, "bot.workspace.remove"),
        [json!({ "bot_id": "b2", "workspace_id": "w1" })]
    );
    for decision in [
        RemoteBotWorkspaceDecisionFfi::Approve,
        RemoteBotWorkspaceDecisionFfi::Deny,
    ] {
        client
            .decide_bot_workspace_request("b2".into(), "r1".into(), decision)
            .await
            .unwrap();
    }
    assert_eq!(
        requests_of(&rig.host, "bot.workspace.request.decide"),
        [
            json!({ "bot_id": "b2", "request_id": "r1", "decision": "approve" }),
            json!({ "bot_id": "b2", "request_id": "r1", "decision": "deny" }),
        ]
    );

    // The record of a Bot's prompt reads as scheduled; the lookup tells which Bot.
    client.attach_session("t1".into()).await.unwrap();
    until("the attach", || {
        !requests_of(&rig.host, "session.attach").is_empty()
    })
    .await;
    for part in [
        json!({ "phase": "begin", "session_id": "t1", "epoch": "e1", "first_message_index": 0, "session_mode": "code" }),
        json!({ "phase": "records", "session_id": "t1", "records": [
            { "seq": 1, "record": { "type": "prompt", "turn_id": 1, "text": "summarise",
                "origin": "bot", "from_bot_name": "Re\u{202e}searcher" } },
            { "seq": 2, "record": { "type": "prompt", "turn_id": 2, "text": "again",
                "origin": "scheduled" } },
        ] }),
        json!({ "phase": "end", "session_id": "t1", "cursor": { "epoch": "e1", "seq": 2 },
               "pending": {}, "turn": { "running": false } }),
    ] {
        rig.host.notify(&conn_id, "session.snapshot", part).await;
    }
    until("the live snapshot", || {
        rig.recorder
            .session_updates()
            .iter()
            .any(|u| u.phase == RemoteSessionPhaseFfi::Live && u.replace)
    })
    .await;
    let snapshot = rig
        .recorder
        .session_updates()
        .into_iter()
        .find(|u| u.replace)
        .unwrap();
    assert_eq!(snapshot.records.len(), 2);
    assert!(snapshot.records.iter().all(|item| matches!(
        item.record,
        RemoteRecordFfi::Prompt {
            origin: RemotePromptOriginFfi::Scheduled,
            ..
        }
    )));
    assert_eq!(
        client.prompt_origin_bot_name("t1".into(), 1).as_deref(),
        Some("Researcher")
    );
    assert_eq!(client.prompt_origin_bot_name("t1".into(), 2), None);
    assert_eq!(client.prompt_origin_bot_name("t1".into(), 99), None);
    assert_eq!(client.prompt_origin_bot_name("t2".into(), 1), None);

    // The Bot's activity changes while the screen shows its chats: they are listed again.
    let changed = |activity: u64| {
        json!({ "bots": [
            { "bot_id": "b1", "name": "Researcher", "description": "Reads the web",
              "status": "idle", "waiting_threads": 0, "last_activity_at": activity },
            { "bot_id": "b2", "name": "Writer", "description": "",
              "status": "requires_action", "waiting_threads": 1,
              "last_activity_at": 1_790_000_000_000_u64 },
        ] })
    };
    rig.host.notify(&conn_id, "bots.changed", changed(5)).await;
    until("the second listing", || {
        requests_of(&rig.host, "bot.threads.list").len() == 2
    })
    .await;
    until("the changed Bots", || {
        matches!(client.bots_state(), RemoteBotsStateFfi::Bots { bots }
            if bots[0].last_activity_at_ms == Some(5))
    })
    .await;

    // Once the screen leaves, the Bots are still reported but the chats are not listed again.
    client.deactivate_bot_threads("b1".into());
    rig.host.notify(&conn_id, "bots.changed", changed(6)).await;
    until("the Bots heard", || {
        heard.all().iter().any(|seen| {
            matches!(seen, SeenBots::Bots(_, RemoteBotsStateFfi::Bots { bots })
                if bots[0].last_activity_at_ms == Some(6))
        })
    })
    .await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(requests_of(&rig.host, "bot.threads.list").len(), 2);

    // With no listener the state is still held, and nothing is called.
    client.set_bots_listener(None);
    let calls = heard.all().len();
    rig.host.notify(&conn_id, "bots.changed", changed(7)).await;
    until("the Bots held", || {
        matches!(client.bots_state(), RemoteBotsStateFfi::Bots { bots }
            if bots[0].last_activity_at_ms == Some(7))
    })
    .await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(heard.all().len(), calls);

    // Disconnecting ends it all.
    client.disconnect().await;
    assert_eq!(client.bots_state(), RemoteBotsStateFfi::Unknown);
    assert_eq!(client.bot_of_thread("t1".into()), None);
    assert_eq!(client.prompt_origin_bot_name("t1".into(), 1), None);
}

#[tokio::test(start_paused = true)]
async fn a_failed_bot_watch_blocks_subsequent_bot_requests() {
    let rig = rig();
    let client = &rig.client;
    let heard = BotsRecorder::default();
    rig.host.configure(|config| {
        config.respond = Some(Arc::new(|method: &str, _params: &Value| match method {
            "bots.watch" | "bot.threads.list" | "bot.thread.create" | "bot.workspaces.list" => {
                Some(Err(RpcError::new(
                    RemoteErrorCode::Internal,
                    "directory unavailable",
                )))
            }
            "sessions.watch" => Some(Ok(json!({ "sessions": [] }))),
            _ => None,
        }));
    });
    client.set_bots_listener(Some(Box::new(heard.clone())));
    rig.host.publish_presence().await;
    let host_id = rig.host.host_id.clone();
    client.connect(host_id.clone()).await.unwrap();
    until("the pairing code", || {
        rig.recorder
            .states()
            .iter()
            .any(|s| s.phase == RemoteConnectionPhaseFfi::Pairing)
    })
    .await;
    let conn_id = rig.host.conns()[0].conn_id.clone();
    rig.host.approve(&conn_id).await;
    until("Unavailable", || {
        heard.all().contains(&SeenBots::Bots(
            host_id.clone(),
            RemoteBotsStateFfi::Unavailable,
        ))
    })
    .await;
    assert_eq!(client.bots_state(), RemoteBotsStateFfi::Unavailable);

    // A screen may still ask; nothing reaches the computer, and a new chat fails at once.
    client.activate_bot_threads("b1".into()).await.unwrap();
    match client.create_bot_thread("b1".into()).await {
        Err(RemoteFfiError::Rpc { code, .. }) => assert_eq!(code, "unknown_session"),
        other => panic!("{other:?}"),
    }
    match client.bot_workspaces("b1".into()).await {
        Err(RemoteFfiError::Rpc { code, .. }) => assert_eq!(code, "unknown_session"),
        other => panic!("{other:?}"),
    }
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(requests_of(&rig.host, "bots.watch").len(), 1);
    assert!(requests_of(&rig.host, "bot.threads.list").is_empty());
    assert!(requests_of(&rig.host, "bot.thread.create").is_empty());
    assert!(requests_of(&rig.host, "bot.workspaces.list").is_empty());
}

#[tokio::test(start_paused = true)]
async fn invalid_arguments_are_refused_before_anything_is_sent() {
    let rig = rig();
    assert!(matches!(
        rig.client.connect(String::new()).await,
        Err(RemoteFfiError::InvalidArgument { .. })
    ));
    assert!(matches!(
        rig.client.repair_host(String::new()).await,
        Err(RemoteFfiError::InvalidArgument { .. })
    ));
    assert_eq!(rig.store.state.lock().unwrap().identity_deletes, 0);
    assert_eq!(
        rig.client.list_models().await,
        Err(RemoteFfiError::NotConnected)
    );
    assert!(rig.client.sessions().is_none());
}

#[tokio::test]
async fn delivery_drops_previous_connections_and_detached_session_callbacks() {
    let (out, queue) = mpsc::unbounded_channel();
    let current = Arc::new(AtomicU64::new(2));
    let recorder = Arc::new(Recorder::default());
    let update = || {
        Box::new(session_update(
            &mut SentMarker::new(),
            &state_with(SessionStatus::Live, 0, 0, &[]),
        ))
    };
    out.send(Out::Sessions(1, "old-host".into(), vec![]))
        .unwrap();
    let (stale, stale_ack) = tokio::sync::oneshot::channel();
    out.send(Out::Session(
        1,
        Arc::new(AtomicBool::new(true)),
        update(),
        stale,
    ))
    .unwrap();
    let detached = Arc::new(AtomicBool::new(true));
    let (removed, removed_ack) = tokio::sync::oneshot::channel();
    out.send(Out::Session(2, Arc::clone(&detached), update(), removed))
        .unwrap();
    detached.store(false, Ordering::SeqCst);
    let (current_update, mut current_ack) = tokio::sync::oneshot::channel();
    out.send(Out::Session(
        2,
        Arc::new(AtomicBool::new(true)),
        update(),
        current_update,
    ))
    .unwrap();
    assert_eq!(
        current_ack.try_recv(),
        Err(tokio::sync::oneshot::error::TryRecvError::Empty)
    );
    drop(out);
    deliver(queue, recorder.clone(), current, Arc::default()).await;
    assert!(stale_ack.await.is_err());
    assert!(removed_ack.await.is_err());
    assert!(current_ack.await.is_ok());
    let seen = recorder.all();
    assert_eq!(seen.len(), 1);
    assert!(matches!(seen[0], Seen::Session(_)));
}

#[tokio::test]
async fn bots_calls_reach_the_listener_in_order_and_old_connections_are_dropped() {
    let (out, queue) = mpsc::unbounded_channel();
    let current = Arc::new(AtomicU64::new(2));
    let recorder = Arc::new(Recorder::default());
    let heard = BotsRecorder::default();
    let slot = BotsListenerSlot::default();
    *slot.lock().unwrap() = Some(Arc::new(heard.clone()));
    let chats = RemoteBotThreadsStateFfi {
        threads: Some(Vec::new()),
        error: None,
    };
    out.send(Out::Bots(
        1,
        "old-host".into(),
        RemoteBotsStateFfi::Unavailable,
    ))
    .unwrap();
    out.send(Out::BotThreads(
        1,
        "old-host".into(),
        "b1".into(),
        chats.clone(),
    ))
    .unwrap();
    out.send(Out::Bots(2, "host".into(), RemoteBotsStateFfi::Unavailable))
        .unwrap();
    out.send(Out::Sessions(2, "host".into(), vec![])).unwrap();
    out.send(Out::BotThreads(
        2,
        "host".into(),
        "b1".into(),
        chats.clone(),
    ))
    .unwrap();
    drop(out);
    deliver(queue, recorder.clone(), current, slot).await;
    assert_eq!(
        heard.all(),
        [
            SeenBots::Bots("host".into(), RemoteBotsStateFfi::Unavailable),
            SeenBots::Threads("host".into(), "b1".into(), chats)
        ]
    );
    let seen = recorder.all();
    assert_eq!(seen.len(), 1, "the session list is the other listener's");
    assert!(matches!(seen[0], Seen::Sessions(..)));
}

#[tokio::test]
async fn bots_calls_are_dropped_while_no_listener_is_set_and_follow_a_replaced_one() {
    let (out, queue) = mpsc::unbounded_channel();
    let current = Arc::new(AtomicU64::new(1));
    let first = BotsRecorder::default();
    let second = BotsRecorder::default();
    let slot = BotsListenerSlot::default();
    let deliver_task = tokio::spawn(deliver(
        queue,
        Arc::new(Recorder::default()),
        current,
        Arc::clone(&slot),
    ));
    let send = |state| out.send(Out::Bots(1, "host".into(), state)).unwrap();
    let settle = || async {
        for _ in 0..64 {
            tokio::task::yield_now().await;
        }
    };

    send(RemoteBotsStateFfi::Unknown);
    settle().await;
    *slot.lock().unwrap() = Some(Arc::new(first.clone()));
    send(RemoteBotsStateFfi::Unavailable);
    settle().await;
    *slot.lock().unwrap() = Some(Arc::new(second.clone()));
    send(RemoteBotsStateFfi::Bots { bots: Vec::new() });
    settle().await;
    *slot.lock().unwrap() = None;
    send(RemoteBotsStateFfi::Unknown);
    settle().await;

    assert_eq!(
        first.all(),
        [SeenBots::Bots(
            "host".into(),
            RemoteBotsStateFfi::Unavailable
        )]
    );
    assert_eq!(
        second.all(),
        [SeenBots::Bots(
            "host".into(),
            RemoteBotsStateFfi::Bots { bots: Vec::new() }
        )]
    );
    drop(out);
    deliver_task.await.unwrap();
}

#[test]
fn the_relay_forwards_bots_and_their_chats_only_while_its_connection_is_current() {
    let (out, mut queue) = mpsc::unbounded_channel();
    let current = Arc::new(AtomicU64::new(3));
    let relay = SessionsRelay {
        out,
        current: Arc::clone(&current),
        generation: 3,
        host_id: "host".into(),
    };
    relay.on_bots(&BotsState::Unavailable);
    relay.on_bot_threads("b1", &BotThreadsState::default());
    current.store(4, Ordering::SeqCst);
    relay.on_bots(&BotsState::Unknown);
    relay.on_bot_threads("b2", &BotThreadsState::default());

    match queue.try_recv() {
        Ok(Out::Bots(generation, host_id, state)) => {
            assert_eq!(generation, 3);
            assert_eq!(host_id, "host");
            assert_eq!(state, RemoteBotsStateFfi::Unavailable);
        }
        _ => panic!("the Bots were not forwarded first"),
    }
    match queue.try_recv() {
        Ok(Out::BotThreads(generation, host_id, bot_id, state)) => {
            assert_eq!(generation, 3);
            assert_eq!((host_id.as_str(), bot_id.as_str()), ("host", "b1"));
            assert_eq!(state, RemoteBotThreadsStateFfi::default());
        }
        _ => panic!("the chats were not forwarded second"),
    }
    assert!(
        queue.try_recv().is_err(),
        "nothing after the connection was replaced"
    );
}

// Block connection construction at its push-id read. On the broken code the
// generation is already advanced, but active has not yet been installed; a
// disconnect can finish and the old constructor then resurrects the link.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn disconnect_cannot_be_undone_by_an_inflight_connection_install() {
    let rig = rig();
    let client = Arc::new(rig.client);
    let gated = Arc::clone(&client);
    let (ready, waiting) = std::sync::mpsc::channel();
    let gate = std::thread::spawn(move || {
        let push_id = gated.core.push_installation_id.lock().unwrap();
        ready.send(()).unwrap();
        while gated.core.current.load(Ordering::SeqCst) == 0 {
            std::thread::yield_now();
        }
        // The atomic implementation holds active for construction: let that
        // transaction finish so disconnect can follow. The old one leaves it
        // unlocked, allowing disconnect to advance the generation first.
        while gated.core.current.load(Ordering::SeqCst) == 1 {
            match gated.core.active.try_lock() {
                Ok(active) => drop(active),
                Err(std::sync::TryLockError::WouldBlock) => break,
                Err(error) => panic!("active mutex poisoned: {error}"),
            }
            std::thread::yield_now();
        }
        drop(push_id);
    });
    waiting.recv().unwrap();
    let starting = Arc::clone(&client);
    let runtime = tokio::runtime::Handle::current();
    let connect = std::thread::spawn(move || {
        let _runtime = runtime.enter();
        starting.start_connection("second-host").unwrap();
    });
    while client.core.current.load(Ordering::SeqCst) == 0 {
        tokio::task::yield_now().await;
    }
    client.disconnect().await;
    connect.join().unwrap();
    gate.join().unwrap();
    assert!(
        client.connection_state().is_none(),
        "disconnect must end an already-started connection transaction"
    );
}

struct PausedResetKeys {
    inner: Arc<dyn ViewerKeys>,
    entered: tokio::sync::Notify,
    release: tokio::sync::Notify,
}

struct PausedHostKeys {
    inner: Arc<dyn ViewerKeys>,
    pause_pin: bool,
    entered: tokio::sync::Notify,
    release: tokio::sync::Notify,
}

struct PausedDeleteKeys {
    inner: Arc<dyn ViewerKeys>,
    pause: AtomicBool,
    entered: tokio::sync::Notify,
    release: tokio::sync::Notify,
}

#[async_trait]
impl ViewerKeys for PausedDeleteKeys {
    async fn identity(&self) -> Result<DeviceIdentity, KeysError> {
        self.inner.identity().await
    }
    async fn reset_identity(&self) -> Result<(), KeysError> {
        self.inner.reset_identity().await
    }
    async fn pinned_host(&self, id: &str) -> Option<PinnedHost> {
        self.inner.pinned_host(id).await
    }
    async fn pin(&self, host: PinnedHost) {
        self.inner.pin(host).await;
    }
    async fn unpair(&self, id: &str) {
        if self.pause.load(Ordering::SeqCst) {
            self.entered.notify_one();
            self.release.notified().await;
        }
        self.inner.unpair(id).await;
    }
}

fn paused_delete_keys(rig: &Rig) -> Arc<PausedDeleteKeys> {
    Arc::new(PausedDeleteKeys {
        inner: rig.client.core.parts.keys.clone(),
        pause: AtomicBool::new(false),
        entered: tokio::sync::Notify::new(),
        release: tokio::sync::Notify::new(),
    })
}

#[async_trait]
impl ViewerKeys for PausedHostKeys {
    async fn identity(&self) -> Result<DeviceIdentity, KeysError> {
        self.inner.identity().await
    }
    async fn reset_identity(&self) -> Result<(), KeysError> {
        self.inner.reset_identity().await
    }
    async fn pinned_host(&self, id: &str) -> Option<PinnedHost> {
        self.inner.pinned_host(id).await
    }
    async fn pin(&self, host: PinnedHost) {
        if self.pause_pin {
            self.entered.notify_one();
            self.release.notified().await;
        }
        self.inner.pin(host).await;
    }
    async fn unpair(&self, id: &str) {
        if !self.pause_pin {
            self.entered.notify_one();
            self.release.notified().await;
        }
        self.inner.unpair(id).await;
    }
}

fn client_with_keys(rig: &Rig, keys: Arc<dyn ViewerKeys>) -> Arc<RemoteControlCore> {
    let parts = &rig.client.core.parts;
    Arc::new(RemoteControlCore::from_parts(
        Parts {
            uid: parts.uid.clone(),
            rtdb: parts.rtdb.clone(),
            keys,
            coordinator: parts.coordinator.clone(),
            clock: parts.clock.clone(),
            random: parts.random.clone(),
            peers: parts.peers.clone(),
            media_offer_handler: parts.media_offer_handler.clone(),
            device_name: parts.device_name.clone(),
            app_version: parts.app_version.clone(),
        },
        rig.recorder.clone(),
    ))
}

fn pin_for(host: &str) -> PinnedHost {
    PinnedHost {
        host_id: host.into(),
        host_key: "key".into(),
        name: "Mac".into(),
        paired_at: 1,
    }
}

fn connection_keys(client: &RemoteControlCore, host: &str) -> Arc<ConnectionKeys> {
    let active = client.core.active.lock().unwrap();
    let active = active.as_ref().unwrap();
    assert_eq!(active.host_id, host);
    let gate = client.core.parts.coordinator.host_gates.get(host);
    Arc::new(ConnectionKeys {
        inner: client.core.parts.keys.clone(),
        host_id: host.into(),
        trust_epoch: AtomicU64::new(gate.trust_epoch.load(Ordering::SeqCst)),
        gate,
        coordinator: client.core.parts.coordinator.clone(),
        root_id: active.root.id.clone(),
    })
}

#[tokio::test]
async fn ordinary_switch_preserves_queued_approval_and_revocation_writes() {
    let rig = rig();
    let client = &rig.client;
    client.connect("a".into()).await.unwrap();
    let keys = connection_keys(client, "a");
    let gate = keys.gate.clone();
    let held = gate.lock.lock().await;
    let pin = keys.pin(pin_for("a"));
    tokio::pin!(pin);
    assert_pending(pin.as_mut()).await;
    client.connect("b".into()).await.unwrap();
    drop(held);
    pin.await;
    assert!(client.core.parts.keys.pinned_host("a").await.is_some());

    client.connect("a".into()).await.unwrap();
    let keys = connection_keys(client, "a");
    let gate = keys.gate.clone();
    let held = gate.lock.lock().await;
    let unpair = keys.unpair("a");
    tokio::pin!(unpair);
    assert_pending(unpair.as_mut()).await;
    client.disconnect().await;
    drop(held);
    unpair.await;
    assert!(client.core.parts.keys.pinned_host("a").await.is_none());
}

#[tokio::test]
async fn repair_rejects_old_pairing_writes_after_new_pairing() {
    let rig = rig();
    let client = &rig.client;
    client.connect("a".into()).await.unwrap();
    let old_keys = connection_keys(client, "a");
    client.disconnect().await;
    client.repair_host("a".into()).await.unwrap();
    let new_keys = connection_keys(client, "a");
    let mut new_pin = pin_for("a");
    new_pin.host_key = "new key".into();
    new_keys.pin(new_pin).await;
    old_keys.unpair("a").await;
    old_keys.pin(pin_for("a")).await;
    assert_eq!(
        client
            .core
            .parts
            .keys
            .pinned_host("a")
            .await
            .unwrap()
            .host_key,
        "new key"
    );
}

#[tokio::test]
async fn repair_on_an_active_non_revoked_host_is_a_noop() {
    let rig = rig();
    let client = &rig.client;
    client.connect("a".into()).await.unwrap();
    let keys = connection_keys(client, "a");
    let generation = client.core.current.load(Ordering::SeqCst);
    client.repair_host("a".into()).await.unwrap();
    assert_eq!(client.core.current.load(Ordering::SeqCst), generation);
    assert_eq!(
        keys.gate.trust_epoch.load(Ordering::SeqCst),
        keys.trust_epoch.load(Ordering::SeqCst)
    );
    assert_eq!(rig.store.state.lock().unwrap().identity_deletes, 0);
}

#[tokio::test(start_paused = true)]
async fn repair_keeps_existing_session_watchers() {
    use remote_control_client::signaling::AnswerRejectReason;
    let rig = rig();
    rig.host
        .configure(|config| config.reject = Some(AnswerRejectReason::Revoked));
    rig.host.publish_presence().await;
    let host = rig.host.host_id.clone();
    let other = client_with_keys(&rig, rig.client.core.parts.keys.clone());
    let unrelated = client_with_keys(&rig, rig.client.core.parts.keys.clone());
    rig.client.connect(host.clone()).await.unwrap();
    rig.client.attach_session("s1".into()).await.unwrap();
    other.connect(host.clone()).await.unwrap();
    unrelated.connect("different-host".into()).await.unwrap();
    until("revoked", || {
        rig.client.connection_state().is_some_and(|state| {
            state.phase == RemoteConnectionPhaseFfi::Failed
                && state
                    .failure
                    .is_some_and(|failure| failure.kind == RemoteFailureKindFfi::Revoked)
        })
    })
    .await;
    until("other revoked", || {
        other.connection_state().is_some_and(|state| {
            state.phase == RemoteConnectionPhaseFfi::Failed
                && state
                    .failure
                    .is_some_and(|failure| failure.kind == RemoteFailureKindFfi::Revoked)
        })
    })
    .await;
    rig.client.repair_host(host).await.unwrap();
    let active = rig.client.core.active.lock().unwrap();
    assert!(active.as_ref().unwrap().watchers.contains_key("s1"));
    drop(active);
    assert!(other.connection_state().is_none());
    assert_eq!(
        unrelated.connection_state().unwrap().host_id,
        "different-host"
    );
}

#[tokio::test]
async fn attempt_scope_remains_old_after_in_place_successful_repair() {
    let rig = rig();
    let client = &rig.client;
    client.connect("a".into()).await.unwrap();
    let root = connection_keys(client, "a");
    let old = root.for_attempt().unwrap();
    root.reset_identity().await.unwrap();
    let fresh = root.for_attempt().unwrap();
    let mut pin = pin_for("a");
    pin.host_key = "new key".into();
    fresh.pin(pin).await;
    old.unpair("a").await;
    old.pin(pin_for("a")).await;
    assert_eq!(
        client
            .core
            .parts
            .keys
            .pinned_host("a")
            .await
            .unwrap()
            .host_key,
        "new key"
    );
}

#[tokio::test]
async fn forget_serializes_same_host_and_discards_old_epoch_writes() {
    let rig = rig();
    let keys = Arc::new(PausedHostKeys {
        inner: rig.client.core.parts.keys.clone(),
        pause_pin: false,
        entered: tokio::sync::Notify::new(),
        release: tokio::sync::Notify::new(),
    });
    let client = client_with_keys(&rig, keys.clone());
    client.connect("a".into()).await.unwrap();
    let old_keys = connection_keys(&client, "a");
    let forgetting = client.clone();
    let forget = tokio::spawn(async move { forgetting.forget_host("a".into()).await });
    keys.entered.notified().await;

    // Another host is independent even while A's persistent deletion is paused.
    client.connect("b".into()).await.unwrap();
    assert_eq!(client.connection_state().unwrap().host_id, "b");
    let late_pin = old_keys.pin(pin_for("a"));
    tokio::pin!(late_pin);
    assert_pending(late_pin.as_mut()).await;
    let reconnect = client.connect("a".into());
    tokio::pin!(reconnect);
    assert_pending(reconnect.as_mut()).await;
    assert_eq!(client.connection_state().unwrap().host_id, "b");
    keys.release.notify_one();
    forget.await.unwrap();
    late_pin.await;
    reconnect.await.unwrap();
    assert!(keys.inner.pinned_host("a").await.is_none());
    assert_eq!(client.connection_state().unwrap().host_id, "a");
    let new_keys = connection_keys(&client, "a");
    new_keys.pin(pin_for("a")).await;
    old_keys.unpair("a").await;
    // An old viewer must not obtain a fresh trust epoch by starting an attempt
    // after the forget, even if its dial task was scheduled late.
    old_keys.for_attempt().unwrap().unpair("a").await;
    assert!(keys.inner.pinned_host("a").await.is_some());
}

#[tokio::test]
async fn forget_waits_for_inflight_pin_then_removes_it() {
    let rig = rig();
    let keys = Arc::new(PausedHostKeys {
        inner: rig.client.core.parts.keys.clone(),
        pause_pin: true,
        entered: tokio::sync::Notify::new(),
        release: tokio::sync::Notify::new(),
    });
    let client = client_with_keys(&rig, keys.clone());
    client.connect("a".into()).await.unwrap();
    let old_keys = connection_keys(&client, "a");
    let pin = tokio::spawn(async move { old_keys.pin(pin_for("a")).await });
    keys.entered.notified().await;
    let forget = client.forget_host("a".into());
    tokio::pin!(forget);
    assert_pending(forget.as_mut()).await;
    keys.release.notify_one();
    pin.await.unwrap();
    forget.await;
    assert!(keys.inner.pinned_host("a").await.is_none());
    assert!(client.connection_state().is_none());
}

#[tokio::test]
async fn replacement_core_forget_invalidates_old_core_pin_and_cached_read() {
    let rig = rig();
    let coordinator = rig.client.core.parts.coordinator.clone();
    let replacement_store: Arc<dyn ViewerKeys> = Arc::new(KeyStoreBridge::with_coordinator(
        rig.store.boxed(),
        coordinator,
    ));
    let paused = Arc::new(PausedHostKeys {
        inner: replacement_store.clone(),
        pause_pin: false,
        entered: tokio::sync::Notify::new(),
        release: tokio::sync::Notify::new(),
    });
    let replacement = client_with_keys(&rig, paused.clone());
    rig.client.connect("a".into()).await.unwrap();
    let old_keys = connection_keys(&rig.client, "a");
    old_keys.pin(pin_for("a")).await;
    assert!(rig.client.core.parts.keys.pinned_host("a").await.is_some());

    let forgetting = replacement.clone();
    let forget = tokio::spawn(async move { forgetting.forget_host("a".into()).await });
    paused.entered.notified().await;
    let delayed_pin = old_keys.pin(pin_for("a"));
    tokio::pin!(delayed_pin);
    assert_pending(delayed_pin.as_mut()).await;
    paused.release.notify_one();
    forget.await.unwrap();
    delayed_pin.await;
    assert!(rig.client.core.parts.keys.pinned_host("a").await.is_none());
    assert!(replacement_store.pinned_host("a").await.is_none());
    assert!(!rig.store.state.lock().unwrap().pins.contains_key("a"));
}

#[tokio::test]
async fn replacement_core_forget_waits_for_an_old_core_inflight_pin() {
    let rig = rig();
    let paused = Arc::new(PausedHostKeys {
        inner: rig.client.core.parts.keys.clone(),
        pause_pin: true,
        entered: tokio::sync::Notify::new(),
        release: tokio::sync::Notify::new(),
    });
    let old_client = client_with_keys(&rig, paused.clone());
    let replacement_store: Arc<dyn ViewerKeys> = Arc::new(KeyStoreBridge::with_coordinator(
        rig.store.boxed(),
        rig.client.core.parts.coordinator.clone(),
    ));
    let replacement = client_with_keys(&rig, replacement_store.clone());
    old_client.connect("a".into()).await.unwrap();
    let old_keys = connection_keys(&old_client, "a");
    let pin = tokio::spawn(async move { old_keys.pin(pin_for("a")).await });
    paused.entered.notified().await;
    let forget = replacement.forget_host("a".into());
    tokio::pin!(forget);
    assert_pending(forget.as_mut()).await;
    paused.release.notify_one();
    pin.await.unwrap();
    forget.await;
    assert!(replacement_store.pinned_host("a").await.is_none());
    assert!(old_client.core.parts.keys.pinned_host("a").await.is_none());
    assert!(!rig.store.state.lock().unwrap().pins.contains_key("a"));
}

#[tokio::test(start_paused = true)]
async fn replacement_forget_stops_old_live_viewer_and_reconnect_persists_pin() {
    let rig = rig();
    let replacement = client_with_keys(
        &rig,
        Arc::new(KeyStoreBridge::with_coordinator(
            rig.store.boxed(),
            rig.client.core.parts.coordinator.clone(),
        )),
    );
    let unrelated = client_with_keys(&rig, rig.client.core.parts.keys.clone());
    rig.host.publish_presence().await;
    let host = rig.host.host_id.clone();
    rig.client.connect(host.clone()).await.unwrap();
    until("first pairing", || {
        rig.client
            .connection_state()
            .is_some_and(|s| s.phase == RemoteConnectionPhaseFfi::Pairing)
    })
    .await;
    rig.host.approve(&rig.host.conns()[0].conn_id).await;
    until("first ready", || {
        rig.client
            .connection_state()
            .is_some_and(|s| s.phase == RemoteConnectionPhaseFfi::Ready)
    })
    .await;
    replacement.connect(host.clone()).await.unwrap();
    until("replacement ready", || {
        replacement
            .connection_state()
            .is_some_and(|s| s.phase == RemoteConnectionPhaseFfi::Ready)
    })
    .await;
    unrelated.connect("different-host".into()).await.unwrap();
    replacement.forget_host(host.clone()).await;
    assert!(rig.client.connection_state().is_none());
    assert!(replacement.connection_state().is_none());
    assert!(matches!(
        rig.client.list_apps().await,
        Err(RemoteFfiError::NotConnected)
    ));
    assert_eq!(
        unrelated.connection_state().unwrap().host_id,
        "different-host"
    );

    rig.client.connect(host.clone()).await.unwrap();
    until("reconnected and pinned", || {
        rig.client
            .connection_state()
            .is_some_and(|s| s.phase == RemoteConnectionPhaseFfi::Ready)
            && rig.store.state.lock().unwrap().pins.contains_key(&host)
    })
    .await;
}

#[tokio::test]
async fn invalidating_a_collected_old_root_does_not_stop_its_replacement() {
    let rig = rig();
    rig.client.connect("a".into()).await.unwrap();
    let old = rig
        .client
        .core
        .active
        .lock()
        .unwrap()
        .as_ref()
        .unwrap()
        .root
        .clone();
    rig.client.connect("b".into()).await.unwrap();
    old.invalidate();
    assert_eq!(rig.client.connection_state().unwrap().host_id, "b");
}

#[tokio::test]
async fn forgetting_an_old_host_does_not_disconnect_its_replacement() {
    let rig = rig();
    rig.client.connect("a".into()).await.unwrap();
    rig.client.connect("b".into()).await.unwrap();
    rig.client.forget_host("a".into()).await;
    assert_eq!(rig.client.connection_state().unwrap().host_id, "b");
}

#[async_trait]
impl ViewerKeys for PausedResetKeys {
    async fn identity(&self) -> Result<DeviceIdentity, KeysError> {
        self.inner.identity().await
    }
    async fn reset_identity(&self) -> Result<(), KeysError> {
        self.entered.notify_one();
        self.release.notified().await;
        self.inner.reset_identity().await
    }
    async fn pinned_host(&self, id: &str) -> Option<PinnedHost> {
        self.inner.pinned_host(id).await
    }
    async fn pin(&self, host: PinnedHost) {
        self.inner.pin(host).await;
    }
    async fn unpair(&self, id: &str) {
        self.inner.unpair(id).await;
    }
}

struct FailedResetKeys(Arc<dyn ViewerKeys>);

#[async_trait]
impl ViewerKeys for FailedResetKeys {
    async fn identity(&self) -> Result<DeviceIdentity, KeysError> {
        self.0.identity().await
    }
    async fn reset_identity(&self) -> Result<(), KeysError> {
        Err(KeysError("reset failed".into()))
    }
    async fn pinned_host(&self, id: &str) -> Option<PinnedHost> {
        self.0.pinned_host(id).await
    }
    async fn pin(&self, host: PinnedHost) {
        self.0.pin(host).await;
    }
    async fn unpair(&self, id: &str) {
        self.0.unpair(id).await;
    }
}

#[tokio::test]
async fn failed_repair_does_not_invalidate_the_existing_trust_epoch() {
    let rig = rig();
    let client = client_with_keys(
        &rig,
        Arc::new(FailedResetKeys(rig.client.core.parts.keys.clone())),
    );
    client.connect("a".into()).await.unwrap();
    let old_keys = connection_keys(&client, "a");
    client.disconnect().await;
    assert!(matches!(
        client.repair_host("a".into()).await,
        Err(RemoteFfiError::KeyStore { .. })
    ));
    old_keys.pin(pin_for("a")).await;
    assert!(client.core.parts.keys.pinned_host("a").await.is_some());
    assert!(client.connection_state().is_none());
}

#[tokio::test(start_paused = true)]
async fn failed_in_place_repair_preserves_connection_and_trust() {
    use remote_control_client::signaling::AnswerRejectReason;
    let rig = rig();
    let client = client_with_keys(
        &rig,
        Arc::new(FailedResetKeys(rig.client.core.parts.keys.clone())),
    );
    rig.host
        .configure(|config| config.reject = Some(AnswerRejectReason::Revoked));
    rig.host.publish_presence().await;
    let host = rig.host.host_id.clone();
    client.connect(host.clone()).await.unwrap();
    let old_keys = connection_keys(&client, &host);
    until("revoked", || {
        client.connection_state().is_some_and(|s| {
            s.phase == RemoteConnectionPhaseFfi::Failed
                && s.failure
                    .is_some_and(|f| f.kind == RemoteFailureKindFfi::Revoked)
        })
    })
    .await;
    let generation = client.core.current.load(Ordering::SeqCst);
    client.repair_host(host.clone()).await.unwrap();
    assert_eq!(client.core.current.load(Ordering::SeqCst), generation);
    old_keys.pin(pin_for(&host)).await;
    assert!(client.core.parts.keys.pinned_host(&host).await.is_some());
    assert_eq!(
        client.connection_state().unwrap().phase,
        RemoteConnectionPhaseFfi::Failed
    );
}

#[tokio::test(start_paused = true)]
async fn retry_and_connect_wait_for_in_place_repair_reset() {
    use remote_control_client::signaling::AnswerRejectReason;
    let rig = rig();
    let keys = Arc::new(PausedResetKeys {
        inner: rig.client.core.parts.keys.clone(),
        entered: tokio::sync::Notify::new(),
        release: tokio::sync::Notify::new(),
    });
    let client = client_with_keys(&rig, keys.clone());
    rig.host
        .configure(|config| config.reject = Some(AnswerRejectReason::Revoked));
    rig.host.publish_presence().await;
    let host = rig.host.host_id.clone();
    client.connect(host.clone()).await.unwrap();
    until("revoked", || {
        client.connection_state().is_some_and(|s| {
            s.phase == RemoteConnectionPhaseFfi::Failed
                && s.failure
                    .is_some_and(|f| f.kind == RemoteFailureKindFfi::Revoked)
        })
    })
    .await;
    let old_keys = connection_keys(&client, &host);
    keys.inner.pin(pin_for(&host)).await;
    let repairing = client.clone();
    let repairing_host = host.clone();
    let repair = tokio::spawn(async move { repairing.repair_host(repairing_host).await });
    keys.entered.notified().await;
    let old_unpair = old_keys.unpair(&host);
    tokio::pin!(old_unpair);
    assert_pending(old_unpair.as_mut()).await;
    let retry = client.retry();
    tokio::pin!(retry);
    assert_pending(retry.as_mut()).await;
    let connect = client.connect(host.clone());
    tokio::pin!(connect);
    assert_pending(connect.as_mut()).await;
    assert_eq!(
        client.connection_state().unwrap().phase,
        RemoteConnectionPhaseFfi::Failed
    );
    keys.release.notify_one();
    repair.await.unwrap().unwrap();
    assert!(
        keys.inner.pinned_host(&host).await.is_none(),
        "successful repair must clear the revoked pin before discarding the old unpair"
    );
    old_unpair.await;
    retry.await;
    connect.await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn cancelled_active_repair_finishes_delete_and_invalidates_old_scope() {
    use remote_control_client::signaling::AnswerRejectReason;
    let rig = rig();
    let keys = paused_delete_keys(&rig);
    let client = client_with_keys(&rig, keys.clone());
    let replacement = client_with_keys(&rig, keys.inner.clone());
    rig.host
        .configure(|config| config.reject = Some(AnswerRejectReason::Revoked));
    rig.host.publish_presence().await;
    let host = rig.host.host_id.clone();
    client.connect(host.clone()).await.unwrap();
    client.attach_session("s1".into()).await.unwrap();
    until("revoked", || {
        client.connection_state().is_some_and(|s| {
            s.phase == RemoteConnectionPhaseFfi::Failed
                && s.failure
                    .is_some_and(|f| f.kind == RemoteFailureKindFfi::Revoked)
        })
    })
    .await;
    let old_keys = connection_keys(&client, &host);
    keys.inner.pin(pin_for(&host)).await;
    keys.pause.store(true, Ordering::SeqCst);
    let repairing = client.clone();
    let repair_host = host.clone();
    let repair = tokio::spawn(async move { repairing.repair_host(repair_host).await });
    keys.entered.notified().await;
    repair.abort();
    assert!(repair.await.unwrap_err().is_cancelled());
    let stale_pin = old_keys.pin(pin_for(&host));
    tokio::pin!(stale_pin);
    assert_pending(stale_pin.as_mut()).await;
    let connect = replacement.connect(host.clone());
    tokio::pin!(connect);
    assert_pending(connect.as_mut()).await;
    rig.host.configure(|config| config.reject = None);
    keys.pause.store(false, Ordering::SeqCst);
    keys.release.notify_one();
    stale_pin.await;
    connect.await.unwrap();
    assert!(keys.inner.pinned_host(&host).await.is_none());
    assert!(client
        .core
        .active
        .lock()
        .unwrap()
        .as_ref()
        .unwrap()
        .watchers
        .contains_key("s1"));
    let fresh = connection_keys(&replacement, &host);
    fresh.pin(pin_for(&host)).await;
    assert!(keys.inner.pinned_host(&host).await.is_some());
}

#[tokio::test]
async fn cancelled_inactive_repair_finishes_before_new_connection() {
    let rig = rig();
    let keys = paused_delete_keys(&rig);
    let client = client_with_keys(&rig, keys.clone());
    let replacement = client_with_keys(&rig, keys.inner.clone());
    client.connect("a".into()).await.unwrap();
    let old_keys = connection_keys(&client, "a");
    client.disconnect().await;
    keys.inner.pin(pin_for("a")).await;
    keys.pause.store(true, Ordering::SeqCst);
    let repairing = client.clone();
    let repair = tokio::spawn(async move { repairing.repair_host("a".into()).await });
    keys.entered.notified().await;
    repair.abort();
    assert!(repair.await.unwrap_err().is_cancelled());
    let stale_pin = old_keys.pin(pin_for("a"));
    tokio::pin!(stale_pin);
    assert_pending(stale_pin.as_mut()).await;
    let connect = replacement.connect("a".into());
    tokio::pin!(connect);
    assert_pending(connect.as_mut()).await;
    keys.release.notify_one();
    stale_pin.await;
    connect.await.unwrap();
    assert!(keys.inner.pinned_host("a").await.is_none());
    connection_keys(&replacement, "a").pin(pin_for("a")).await;
    assert!(keys.inner.pinned_host("a").await.is_some());
}

#[tokio::test]
async fn cancelled_forget_keeps_lock_until_delete_finishes() {
    let rig = rig();
    let keys = paused_delete_keys(&rig);
    let client = client_with_keys(&rig, keys.clone());
    let replacement = client_with_keys(&rig, keys.inner.clone());
    client.connect("a".into()).await.unwrap();
    let old_keys = connection_keys(&client, "a");
    keys.inner.pin(pin_for("a")).await;
    keys.pause.store(true, Ordering::SeqCst);
    let forgetting = client.clone();
    let forget = tokio::spawn(async move { forgetting.forget_host("a".into()).await });
    keys.entered.notified().await;
    forget.abort();
    assert!(forget.await.unwrap_err().is_cancelled());
    let stale_pin = old_keys.pin(pin_for("a"));
    tokio::pin!(stale_pin);
    assert_pending(stale_pin.as_mut()).await;
    let connect = replacement.connect("a".into());
    tokio::pin!(connect);
    assert_pending(connect.as_mut()).await;
    keys.release.notify_one();
    stale_pin.await;
    connect.await.unwrap();
    assert!(keys.inner.pinned_host("a").await.is_none());
    connection_keys(&replacement, "a").pin(pin_for("a")).await;
    assert!(keys.inner.pinned_host("a").await.is_some());
}

#[tokio::test(start_paused = true)]
async fn dropping_owner_during_cancelled_forget_stops_unrelated_live_connection() {
    let rig = rig();
    let keys = paused_delete_keys(&rig);
    let client = client_with_keys(&rig, keys.clone());
    rig.host.publish_presence().await;
    let host = rig.host.host_id.clone();
    client.connect(host.clone()).await.unwrap();
    until("pairing", || {
        client
            .connection_state()
            .is_some_and(|state| state.phase == RemoteConnectionPhaseFfi::Pairing)
    })
    .await;
    rig.host.approve(&rig.host.conns()[0].conn_id).await;
    until("ready", || {
        client
            .connection_state()
            .is_some_and(|state| state.phase == RemoteConnectionPhaseFfi::Ready)
    })
    .await;
    let connection = client
        .core
        .active
        .lock()
        .unwrap()
        .as_ref()
        .unwrap()
        .connection
        .clone();
    let weak_core = Arc::downgrade(&client.core);
    client.watch_hosts().await;
    let file_task = Arc::new(FileTask::default());
    client
        .core
        .file_tasks
        .lock()
        .unwrap()
        .insert("file".into(), file_task.clone());
    let generation = client.core.current.load(Ordering::SeqCst);
    keys.inner.pin(pin_for("forgotten-host")).await;
    keys.pause.store(true, Ordering::SeqCst);
    let forgetting = client.clone();
    let forget = tokio::spawn(async move { forgetting.forget_host("forgotten-host".into()).await });
    keys.entered.notified().await;
    forget.abort();
    assert!(forget.await.unwrap_err().is_cancelled());
    drop(client);
    assert_eq!(
        connection.state().phase,
        ConnectionPhase::Idle,
        "dropping the owner must close the unrelated live connection before the delete finishes"
    );
    let retained = weak_core.upgrade().unwrap();
    assert!(retained.active.lock().unwrap().is_none());
    assert!(retained.current.load(Ordering::SeqCst) > generation);
    assert!(retained.hosts_task.lock().unwrap().is_none());
    assert!(file_task.cancel.is_cancelled());
    until("delivery stopped", || retained.delivery.is_finished()).await;
    keys.release.notify_one();
    until("forgotten pin removed", || {
        !rig.store
            .state
            .lock()
            .unwrap()
            .pins
            .contains_key("forgotten-host")
    })
    .await;
}

#[tokio::test]
async fn dropping_owner_during_cancelled_inactive_repair_prevents_reconnect() {
    let rig = rig();
    let keys = Arc::new(PausedResetKeys {
        inner: rig.client.core.parts.keys.clone(),
        entered: tokio::sync::Notify::new(),
        release: tokio::sync::Notify::new(),
    });
    let client = client_with_keys(&rig, keys.clone());
    let weak_core = Arc::downgrade(&client.core);
    let repairing = client.clone();
    let repair = tokio::spawn(async move { repairing.repair_host("repair-host".into()).await });
    keys.entered.notified().await;
    repair.abort();
    assert!(repair.await.unwrap_err().is_cancelled());
    drop(client);
    let retained = weak_core.upgrade().unwrap();
    let closed_generation = retained.current.load(Ordering::SeqCst);
    keys.release.notify_one();
    until("identity deleted", || {
        rig.store.state.lock().unwrap().identity_deletes == 1
    })
    .await;
    until("repair cleanup finished", || {
        retained.repairing.try_lock().is_ok()
    })
    .await;
    assert_eq!(
        retained.current.load(Ordering::SeqCst),
        closed_generation,
        "detached repair must not start a connection after the owner is dropped"
    );
    assert!(retained.active.lock().unwrap().is_none());
}

#[tokio::test(start_paused = true)]
async fn dropping_owner_during_cancelled_active_repair_finishes_cleanup_without_reconnecting() {
    use remote_control_client::signaling::AnswerRejectReason;

    let rig = rig();
    let keys = paused_delete_keys(&rig);
    let client = client_with_keys(&rig, keys.clone());
    rig.host
        .configure(|config| config.reject = Some(AnswerRejectReason::Revoked));
    rig.host.publish_presence().await;
    let host = rig.host.host_id.clone();
    client.connect(host.clone()).await.unwrap();
    until("revoked", || {
        client.connection_state().is_some_and(|state| {
            state.phase == RemoteConnectionPhaseFfi::Failed
                && state
                    .failure
                    .is_some_and(|failure| failure.kind == RemoteFailureKindFfi::Revoked)
        })
    })
    .await;
    let old_keys = connection_keys(&client, &host);
    let epoch = old_keys.gate.trust_epoch.load(Ordering::SeqCst);
    keys.inner.pin(pin_for(&host)).await;
    let connection = client
        .core
        .active
        .lock()
        .unwrap()
        .as_ref()
        .unwrap()
        .connection
        .clone();
    let weak_core = Arc::downgrade(&client.core);
    keys.pause.store(true, Ordering::SeqCst);
    let repairing = client.clone();
    let repair_host = host.clone();
    let repair = tokio::spawn(async move { repairing.repair_host(repair_host).await });
    keys.entered.notified().await;
    repair.abort();
    assert!(repair.await.unwrap_err().is_cancelled());
    drop(client);
    assert_eq!(connection.state().phase, ConnectionPhase::Idle);
    let retained = weak_core.upgrade().unwrap();
    let generation = retained.current.load(Ordering::SeqCst);
    keys.release.notify_one();
    until("active repair cleanup finished", || {
        retained.repairing.try_lock().is_ok()
    })
    .await;
    assert_eq!(rig.store.state.lock().unwrap().identity_deletes, 1);
    assert!(keys.inner.pinned_host(&host).await.is_none());
    assert_eq!(old_keys.gate.trust_epoch.load(Ordering::SeqCst), epoch + 1);
    assert_eq!(retained.current.load(Ordering::SeqCst), generation);
    assert!(retained.active.lock().unwrap().is_none());
    assert_eq!(connection.state().phase, ConnectionPhase::Idle);
}

#[tokio::test]
async fn cancelling_forget_before_admission_has_no_effect() {
    let rig = rig();
    rig.client.connect("a".into()).await.unwrap();
    let keys = connection_keys(&rig.client, "a");
    keys.pin(pin_for("a")).await;
    let gate = keys.gate.clone();
    let held = gate.lock.lock().await;
    let mut forget = Box::pin(rig.client.forget_host("a".into()));
    assert_pending(forget.as_mut()).await;
    drop(forget);
    drop(held);
    assert!(rig.client.core.parts.keys.pinned_host("a").await.is_some());
    assert_eq!(rig.client.connection_state().unwrap().host_id, "a");
}

#[tokio::test(flavor = "current_thread")]
async fn forget_invalidates_live_roots_before_cleanup_task_first_poll() {
    let rig = rig();
    let other = client_with_keys(&rig, rig.client.core.parts.keys.clone());
    rig.client.connect("a".into()).await.unwrap();
    other.connect("a".into()).await.unwrap();
    rig.client.core.parts.keys.pin(pin_for("a")).await;
    let gate = rig.client.core.parts.coordinator.host_gates.get("a");
    let mut forget = Box::pin(rig.client.forget_host("a".into()));
    // This first poll admits the operation and spawns cleanup. On the
    // current-thread runtime the spawned task cannot poll in this call.
    assert_pending(forget.as_mut()).await;
    assert!(rig.client.connection_state().is_none());
    assert!(other.connection_state().is_none());
    assert!(rig.store.state.lock().unwrap().pins.contains_key("a"));
    drop(forget);
    let _guard = gate.lock.lock().await;
    assert!(!rig.store.state.lock().unwrap().pins.contains_key("a"));
}

#[tokio::test(flavor = "current_thread")]
async fn cancelled_forget_retains_host_gate_without_any_live_connection() {
    let rig = rig();
    let keys = paused_delete_keys(&rig);
    keys.pause.store(true, Ordering::SeqCst);
    let client = client_with_keys(&rig, keys.clone());
    let mut forget = Box::pin(client.forget_host("a".into()));
    assert_pending(forget.as_mut()).await;
    drop(forget);
    let mut connect = Box::pin(client.connect("a".into()));
    assert_pending(connect.as_mut()).await;
    keys.entered.notified().await;
    keys.release.notify_one();
    connect.await.unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn repair_snapshots_generation_before_transaction_task_first_poll() {
    let rig = rig();
    let mut repair = Box::pin(rig.client.repair_host("a".into()));
    // Poll the caller through admission, before the spawned task can run.
    assert_pending(repair.as_mut()).await;
    rig.client.connect("b".into()).await.unwrap();
    assert_eq!(rig.store.state.lock().unwrap().identity_deletes, 0);
    repair.await.unwrap();
    assert_eq!(rig.client.connection_state().unwrap().host_id, "b");
}

#[tokio::test]
async fn repair_cannot_replace_another_host_connected_during_identity_reset() {
    let rig = rig();
    let keys = Arc::new(PausedResetKeys {
        inner: rig.client.core.parts.keys.clone(),
        entered: tokio::sync::Notify::new(),
        release: tokio::sync::Notify::new(),
    });
    let client = client_with_keys(&rig, keys.clone());
    let repairing = client.clone();
    let repair = tokio::spawn(async move { repairing.repair_host("a".into()).await });
    keys.entered.notified().await;
    client.connect("b".into()).await.unwrap();
    keys.release.notify_one();
    repair.await.unwrap().unwrap();
    assert_eq!(client.connection_state().unwrap().host_id, "b");
}

#[tokio::test(start_paused = true)]
async fn disconnect_during_repair_without_an_active_host_prevents_a_late_connect() {
    let rig = rig();
    let parts = &rig.client.core.parts;
    let keys = Arc::new(PausedResetKeys {
        inner: parts.keys.clone(),
        entered: tokio::sync::Notify::new(),
        release: tokio::sync::Notify::new(),
    });
    let client = Arc::new(RemoteControlCore::from_parts(
        Parts {
            uid: parts.uid.clone(),
            rtdb: parts.rtdb.clone(),
            keys: keys.clone(),
            coordinator: parts.coordinator.clone(),
            clock: parts.clock.clone(),
            random: parts.random.clone(),
            peers: parts.peers.clone(),
            media_offer_handler: parts.media_offer_handler.clone(),
            device_name: parts.device_name.clone(),
            app_version: parts.app_version.clone(),
        },
        rig.recorder.clone(),
    ));
    let repairing = client.clone();
    let repair = tokio::spawn(async move { repairing.repair_host("second-host".into()).await });
    keys.entered.notified().await;
    client.disconnect().await;
    keys.release.notify_one();
    repair.await.unwrap().unwrap();
    assert!(
        client.connection_state().is_none(),
        "a cancelled repair cannot reconnect a closed client"
    );
}

#[path = "desktop_tests.rs"]
mod desktop_tests;
