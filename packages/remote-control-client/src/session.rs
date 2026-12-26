//! Sessions as a viewer sees them: the list of shared sessions and, per session,
//! the attach / snapshot / live-record state machine of
//! `apps/web/src/remote/remoteClient.ts`.
//!
//! What is left to the UI layer is turning `messages` plus `records` into rows
//! (the TypeScript `TranscriptBuilder`); this module only keeps them complete and
//! in order: it attaches (resuming from the last `(epoch, seq)` when it can),
//! assembles the snapshot the desktop sends in pieces, holds live records back
//! while that is going on, applies them in order, and offers the commands.
//!
//! The computer's Bots ([`BotsState`]) and the chats of a Bot ([`BotThreads`])
//! are kept by the same [`RemoteClient`].

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::num::NonZeroUsize;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use async_trait::async_trait;
use client::protocol::commands::ImageRefDto;
use client::protocol::controls::{ConversationControlsDto, ReasoningSelectionDto};
use client::protocol::events::ClientEvent;
use client::protocol::listings::SessionModeDto;
use client::protocol::message::MessageDto;
use client::protocol::permission::PermissionResponseDto;
use lru::LruCache;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use crate::connection::{ConnectionListener, ConnectionPhase, ConnectionState, ViewerConnection};
use crate::encoding::random_id;
use crate::messages::{
    methods, ImageGetParams, ImageGetResult, ModelsListResult, PermissionModeId, PromptSendResult,
    RemoteCursor, RemotePending, RemotePromptOrigin, RemoteRecord, RemoteSeqRecord,
    RemoteSessionSummary, RemoteTurnState, SessionAttachResult, SessionHistoryResult,
    SessionImageSize, SessionPreviewParams, SessionSnapshotParams, SessionsChangedParams,
    SessionsListResult,
};
use crate::rpc::{RemoteErrorCode, RpcError};
use crate::text::display_text;

mod bots;
mod voice;
pub use bots::{BotThreads, BotThreadsState, BotsState};

/// Longest wait for `session.attach` to answer.
const ATTACH_TIMEOUT: Duration = Duration::from_secs(60);
/// After `session.reset` the desktop sends a new snapshot by itself; if none comes, ask for one.
const RESET_SNAPSHOT_WAIT: Duration = Duration::from_secs(3);
/// Messages asked for per `session.history` page.
const HISTORY_PAGE: u32 = 100;
/// Live records kept while a snapshot is still being assembled.
const MAX_BUFFERED_EVENTS: usize = 5000;
/// Bound records held while the desktop has not identified the fixed mode.
const MAX_MODE_WAIT_EVENTS: usize = 128;
const MAX_MODE_WAIT_BYTES: usize = 4 * 1024 * 1024;
/// Longest name shown of a Bot, in characters.
const BOT_NAME_CHARS: usize = 60;
/// Images a prompt may carry.
pub const MAX_IMAGE_ATTACHMENTS: usize = 4;
/// Media types the desktop accepts for prompt images.
pub const SUPPORTED_IMAGE_MEDIA_TYPES: [&str; 4] =
    ["image/png", "image/jpeg", "image/gif", "image/webp"];

/// Whether a prompt image of this media type is accepted.
pub fn is_supported_image_media_type(media_type: &str) -> bool {
    SUPPORTED_IMAGE_MEDIA_TYPES.contains(&media_type)
}

/// What a session controller needs from the connection; [`ViewerConnection`] implements it.
#[async_trait]
pub trait SessionIo: Send + Sync {
    /// Send a request on the ready link.
    async fn request(
        &self,
        method: &str,
        params: Option<Value>,
        timeout: Option<Duration>,
    ) -> Result<Value, RpcError>;
    /// Send a notification (dropped when not connected).
    async fn notify(&self, method: &str, params: Option<Value>);
    /// Whether the link is ready.
    fn connected(&self) -> bool;
}

#[async_trait]
impl SessionIo for ViewerConnection {
    async fn request(
        &self,
        method: &str,
        params: Option<Value>,
        timeout: Option<Duration>,
    ) -> Result<Value, RpcError> {
        ViewerConnection::request(self, method, params, timeout).await
    }

    async fn notify(&self, method: &str, params: Option<Value>) {
        ViewerConnection::notify(self, method, params).await;
    }

    fn connected(&self) -> bool {
        self.state().phase == ConnectionPhase::Ready
    }
}

/// Where a session stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionStatus {
    /// Attaching, or waiting for the snapshot.
    Loading,
    /// Up to date and following.
    Live,
    /// The connection is down; what is held is what was last received.
    Offline,
    /// The desktop refused the attach; the error says why.
    Error,
    /// The session is no longer shared.
    Closed,
}

/// An error code and a message safe to show.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionError {
    /// The protocol's error code.
    pub code: String,
    /// A message cut for display.
    pub message: String,
}

fn session_error(error: &RpcError) -> SessionError {
    SessionError {
        code: error.code.as_str().to_owned(),
        message: display_text(&error.message, 200),
    }
}

/// Whether a prompt sent from this device is still on its way.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
pub enum OutgoingStatus {
    /// Waiting for the desktop to accept it.
    Sending,
    /// The desktop did not take it; it can be retried or dismissed.
    Failed,
}

/// A prompt this device sent that its own record has not come back for yet.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct OutgoingPrompt {
    /// Also the `client_request_id`, so a retry is recognised as a repeat.
    pub id: String,
    /// The text.
    pub text: String,
    /// Attached images.
    pub images: Vec<ImageRefDto>,
    /// Published original-file receipts attached to this prompt.
    pub file_refs: Vec<String>,
    /// State.
    pub status: OutgoingStatus,
    /// The turn the desktop assigned.
    pub turn_id: Option<u64>,
    /// Error code of a failure.
    pub error: Option<String>,
}

/// One session as the viewer holds it.
#[derive(Debug, Clone, PartialEq)]
pub struct SessionState {
    /// The session.
    pub session_id: String,
    /// Conversation mode from the authoritative snapshot or later live events.
    pub session_mode: Option<SessionModeDto>,
    /// Provisional history for display while a fresh attach is loading.
    pub preview: Option<SessionPreviewParams>,
    /// Where it stands.
    pub status: SessionStatus,
    /// Why the attach failed.
    pub error: Option<SessionError>,
    /// The base conversation (from `first_message_index` on).
    pub messages: VecDeque<MessageDto>,
    /// Index of the first held message.
    pub first_message_index: u64,
    /// Records after the base, ordered by `seq`.
    pub records: Vec<RemoteSeqRecord>,
    /// What the session waits for an answer to.
    pub pending: RemotePending,
    /// Whether a turn runs.
    pub turn: RemoteTurnState,
    /// Model, reasoning and permission controls.
    pub controls: Option<ConversationControlsDto>,
    /// Prompts on their way.
    pub outgoing: Vec<OutgoingPrompt>,
    /// Whether older messages can be fetched.
    pub has_older: bool,
    /// Whether they are being fetched.
    pub loading_older: bool,
    /// An answer lost the race to another device (cleared by the next change).
    pub answered_elsewhere: bool,
}

impl SessionState {
    fn prepend_messages(
        &mut self,
        page: impl DoubleEndedIterator<Item = MessageDto> + ExactSizeIterator,
    ) {
        self.messages.reserve(page.len());
        for message in page.rev() {
            self.messages.push_front(message);
        }
    }

    fn new(session_id: &str) -> Self {
        Self {
            session_id: session_id.to_owned(),
            session_mode: None,
            preview: None,
            status: SessionStatus::Loading,
            error: None,
            messages: VecDeque::new(),
            first_message_index: 0,
            records: Vec::new(),
            pending: RemotePending::default(),
            turn: RemoteTurnState::default(),
            controls: None,
            outgoing: Vec::new(),
            has_older: false,
            loading_older: false,
            answered_elsewhere: false,
        }
    }
}

/// Hears about changes of a session, in order, from one task. Must not block.
pub trait SessionListener: Send + Sync {
    /// The session's state changed.
    fn on_session_state(&self, state: &SessionState);

    /// An asynchronous bridge may acknowledge consumption to keep at most
    /// one update in flight. No session or listener lock is held while waiting.
    fn deliver_session_state(
        &self,
        state: &SessionState,
    ) -> Option<tokio::sync::oneshot::Receiver<()>> {
        self.on_session_state(state);
        None
    }
}

/// A listener that fell behind must discard the old base. The next state is
/// authoritative, even when its epoch reused the previous lengths and seq.
pub const SESSION_DELIVERY_RESYNC: &str = "SESSION_DELIVERY_RESYNC";
const MAX_DELIVERY_CHANGES: usize = 64;
const MAX_DELIVERY_BYTES: usize = 4 * 1024 * 1024;

/// The task owns one reusable mirror. References into the current generation
/// cost no transcript bytes in the queue. Count messages from the end because
/// older pages are prepended, and records from the start because they append.
struct SessionChange {
    state: Box<SessionState>,
    replace: bool,
    older: std::ops::Range<usize>,
    suffix: std::ops::Range<usize>,
    recipients: std::ops::Range<u64>,
    bytes: usize,
}

// A pending page can straddle the ring boundary. Count its wire bytes
// without making the deque contiguous or cloning the page before admission.
struct PendingMessages<'a>(std::collections::vec_deque::Iter<'a, MessageDto>);

impl serde::Serialize for PendingMessages<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_seq(self.0.clone())
    }
}

impl SessionChange {
    fn older_messages<'a>(
        &self,
        state: &'a SessionState,
    ) -> std::collections::vec_deque::Iter<'a, MessageDto> {
        let len = state.messages.len();
        state
            .messages
            .range(len - self.older.end..len - self.older.start)
    }

    fn materialize(&mut self, state: &SessionState) {
        if !self.older.is_empty() {
            self.state.messages = self.older_messages(state).cloned().collect();
            self.older = 0..0;
        }
        if !self.suffix.is_empty() {
            self.state.records = state.records[std::mem::take(&mut self.suffix)].to_vec();
        }
    }

    fn apply(mut self, mirror: &mut SessionState) -> std::ops::Range<u64> {
        if !self.replace {
            mirror.prepend_messages(self.state.messages.drain(..));
            std::mem::swap(&mut self.state.messages, &mut mirror.messages);
            mirror.records.append(&mut self.state.records);
            std::mem::swap(&mut self.state.records, &mut mirror.records);
        }
        *mirror = *self.state;
        self.recipients
    }
}

#[derive(Default)]
struct DeliveryQueue {
    live: bool,
    published: Option<(usize, usize)>,
    transitions: VecDeque<SessionChange>,
    bytes: usize,
    // Keep the admitted prefix, then deliver one explicit invalidation and
    // rebuild from Core. Later subscribers must not see this older warning.
    resync_before: Option<u64>,
}

impl DeliveryQueue {
    fn overflow(&mut self, recipients_end: u64) {
        self.resync_before.get_or_insert(recipients_end);
        self.live = false;
        self.published = None;
    }

    fn pop(&mut self) -> Option<SessionChange> {
        let change = self.transitions.pop_front()?;
        self.bytes -= change.bytes;
        Some(change)
    }

    // Replacing the authoritative base invalidates references into it.
    // Freeze only the outstanding slices, charging each once. A slice that
    // will not fit is never cloned, and invalid ranges cannot cross epochs.
    fn freeze(&mut self, state: &SessionState, recipients_end: u64) {
        for (index, change) in self.transitions.iter_mut().enumerate() {
            if change.older.is_empty() && change.suffix.is_empty() {
                continue;
            }
            let payload = (
                PendingMessages(change.older_messages(state)),
                &state.records[change.suffix.clone()],
            );
            // A short wire record can still occupy a large enum slot.
            let slots = change.older.len() * std::mem::size_of::<MessageDto>()
                + std::mem::size_of_val(payload.1);
            let Some(bytes) = (MAX_DELIVERY_BYTES - self.bytes)
                .checked_sub(slots)
                .and_then(|limit| bounded_size(&payload, limit))
                .map(|wire| slots + wire)
            else {
                self.transitions.truncate(index);
                self.bytes = self.transitions.iter().map(|item| item.bytes).sum();
                self.overflow(recipients_end);
                return;
            };
            self.bytes += bytes;
            change.bytes += bytes;
            change.materialize(state);
        }
    }
}

#[derive(Clone)]
struct Cursor(RemoteCursor);

struct Assembly {
    epoch: String,
    session_mode: Option<SessionModeDto>,
    first: u64,
    messages: Vec<MessageDto>,
    records: Vec<RemoteSeqRecord>,
    mode_wait_pages: usize,
    mode_wait_bytes: usize,
}

struct Core {
    state: SessionState,
    queue: DeliveryQueue,
    approval_response: ApprovalResponse,
    mode_conflicted: bool,
    active: bool,
    attach_id: u64,
    cursor: Option<Cursor>,
    assembly: Option<Assembly>,
    held: Vec<RemoteSeqRecord>,
    held_pending: Option<RemotePending>,
    held_mode_bytes: usize,
    mode_base_pages: usize,
    mode_base_bytes: usize,
    held_dropped_through: Option<u64>,
    awaiting_attach: bool,
    snapshot_finished_during_attach: bool,
    foreground: bool,
    seen_turns: Vec<u64>,
    reset_timer: Option<JoinHandle<()>>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ApprovalResponse {
    Available,
    InFlight,
    Consumed,
}

impl Core {
    /// The unknown-mode base is staged privately until its owner is known.
    /// Do not clone its potentially large transcript into listener queues.
    fn visible_state(&self) -> SessionState {
        self.visible_snapshot(true)
    }

    fn visible_snapshot(&self, include_transcript: bool) -> SessionState {
        if self.state.session_mode.is_none() && !is_team_approval(&self.state.session_id) {
            let mut state = SessionState::new(&self.state.session_id);
            state.status = self.state.status;
            state.error = self.state.error.clone();
            state.preview = self.state.preview.clone();
            state
        } else if !include_transcript {
            let state = &self.state;
            SessionState {
                session_id: state.session_id.clone(),
                session_mode: state.session_mode,
                preview: state.preview.clone(),
                status: state.status,
                error: state.error.clone(),
                messages: VecDeque::new(),
                first_message_index: state.first_message_index,
                records: Vec::new(),
                pending: state.pending.clone(),
                turn: state.turn,
                controls: state.controls.clone(),
                outgoing: state.outgoing.clone(),
                has_older: state.has_older,
                loading_older: state.loading_older,
                answered_elsewhere: state.answered_elsewhere,
            }
        } else {
            self.state.clone()
        }
    }
}

struct SessionInner {
    voice: voice::Inbox,
    session_id: String,
    io: Arc<dyn SessionIo>,
    core: Mutex<Core>,
    listeners: Mutex<Vec<(u64, Arc<dyn SessionListener>)>>,
    next_listener: AtomicU64,
    delivery: mpsc::Sender<()>,
    images: Mutex<LruCache<String, String>>,
}

/// One session. Cheap to clone.
#[derive(Clone)]
pub struct SessionController {
    inner: Arc<SessionInner>,
}

impl std::fmt::Debug for SessionController {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SessionController")
            .field("session_id", &self.inner.session_id)
            .finish_non_exhaustive()
    }
}

fn parse<T: DeserializeOwned>(value: Value) -> Result<T, RpcError> {
    serde_json::from_value(value)
        .map_err(|e| RpcError::new(RemoteErrorCode::Internal, format!("unexpected result: {e}")))
}

impl SessionController {
    /// A controller for `session_id`. Must be created inside a Tokio runtime.
    pub fn new(session_id: impl Into<String>, io: Arc<dyn SessionIo>) -> Self {
        let session_id = session_id.into();
        let (delivery, mut receiver) = mpsc::channel::<()>(1);
        let mut mirror = SessionState::new(&session_id);
        let inner = Arc::new(SessionInner {
            voice: voice::Inbox::default(),
            core: Mutex::new(Core {
                state: SessionState::new(&session_id),
                queue: DeliveryQueue::default(),
                approval_response: ApprovalResponse::Available,
                mode_conflicted: false,
                active: false,
                attach_id: 0,
                cursor: None,
                assembly: None,
                held: Vec::new(),
                held_pending: None,
                held_mode_bytes: 0,
                mode_base_pages: 0,
                mode_base_bytes: 0,
                held_dropped_through: None,
                awaiting_attach: false,
                snapshot_finished_during_attach: false,
                foreground: true,
                seen_turns: Vec::new(),
                reset_timer: None,
            }),
            session_id,
            io,
            listeners: Mutex::new(Vec::new()),
            next_listener: AtomicU64::new(1),
            delivery,
            images: Mutex::new(LruCache::new(NonZeroUsize::new(24).unwrap())),
        });
        let weak: Weak<SessionInner> = Arc::downgrade(&inner);
        tokio::spawn(async move {
            while receiver.recv().await.is_some() {
                loop {
                    let Some(inner) = weak.upgrade() else { return };
                    let change = {
                        let mut core = inner.core.lock().expect("core");
                        let next = inner.next_delivery(&mut core);
                        if next.is_none() && core.queue.published.is_none() {
                            // Release the mirror after the last screen detaches.
                            mirror = SessionState::new(&inner.session_id);
                        }
                        next
                    };
                    let Some(change) = change else { break };
                    let recipients = change.apply(&mut mirror);
                    let listeners: Vec<Arc<dyn SessionListener>> = inner
                        .listeners
                        .lock()
                        .expect("listeners")
                        .iter()
                        .filter(|(id, _)| recipients.contains(id))
                        .map(|(_, l)| Arc::clone(l))
                        .collect();
                    drop(inner);
                    for listener in listeners {
                        if let Some(consumed) = listener.deliver_session_state(&mirror) {
                            let _ = consumed.await;
                        }
                    }
                }
            }
        });
        Self { inner }
    }

    /// The session id.
    pub fn session_id(&self) -> &str {
        &self.inner.session_id
    }

    /// The current state.
    pub fn state(&self) -> SessionState {
        self.inner.core.lock().expect("core").visible_state()
    }

    /// Admit an operation that requires a live, mode-confirmed conversation.
    /// Approval capabilities never carry authority over conversation files.
    pub fn require_conversation_access(&self) -> Result<(), RpcError> {
        require_writable(
            &self.inner.core.lock().expect("core"),
            self.inner.io.connected(),
        )
    }

    /// The name of the Bot that handed over the prompt of turn `turn_id`, cleaned
    /// for display, when the prompt came from a Bot and the Bot gave a name.
    /// Prompts older than the held records have no origin to look up.
    pub fn prompt_bot_name(&self, turn_id: u64) -> Option<String> {
        let core = self.inner.core.lock().expect("core");
        if core.state.session_mode.is_none() {
            return None;
        }
        core.state
            .records
            .iter()
            .rev()
            .find_map(|item| match &item.record {
                RemoteRecord::Prompt {
                    turn_id: id,
                    origin: RemotePromptOrigin::Bot,
                    from_bot_name: Some(name),
                    ..
                } if *id == turn_id => Some(display_text(name, BOT_NAME_CHARS)),
                _ => None,
            })
            .filter(|name| !name.is_empty())
    }

    /// Register a listener; returns an id for [`remove_listener`](Self::remove_listener).
    pub fn add_listener(&self, listener: Arc<dyn SessionListener>) -> u64 {
        self.register_listener(listener, false)
    }

    /// Start with the current state, ordered atomically before subsequent
    /// changes and after any work queued for previous listeners.
    pub fn add_listener_with_state(&self, listener: Arc<dyn SessionListener>) -> u64 {
        self.register_listener(listener, true)
    }

    fn register_listener(&self, listener: Arc<dyn SessionListener>, initial: bool) -> u64 {
        let mut core = self.inner.core.lock().expect("core");
        self.inner.flush_live(&mut core);
        let id = self.inner.next_listener.fetch_add(1, Ordering::SeqCst);
        self.inner
            .listeners
            .lock()
            .expect("listeners")
            .push((id, listener));
        if initial {
            core.queue.published = None;
            self.inner.enqueue(&mut core, id);
            self.inner.wake_delivery();
        }
        id
    }

    /// Unregister a listener.
    pub fn remove_listener(&self, id: u64) {
        let mut core = self.inner.core.lock().expect("core");
        let mut listeners = self.inner.listeners.lock().expect("listeners");
        listeners.retain(|(i, _)| *i != id);
        if listeners.is_empty() {
            core.queue = DeliveryQueue::default();
            self.inner.wake_delivery();
        }
    }

    /// The screen is showing this session: attach now if connected, and again after every reconnect.
    pub fn activate(&self) {
        self.inner.core.lock().expect("core").active = true;
        if self.inner.io.connected() {
            self.spawn_attach();
        }
    }

    /// The screen left the session.
    pub fn deactivate(&self) {
        {
            let mut core = self.inner.core.lock().expect("core");
            if !core.active {
                return;
            }
            core.active = false;
            self.inner.voice.clear();
            core.attach_id += 1;
            if core.state.preview.is_some() {
                self.inner.commit(&mut core, |s| s.preview = None);
            }
            if let Some(timer) = core.reset_timer.take() {
                timer.abort();
            }
        }
        if self.inner.io.connected() {
            let inner = Arc::clone(&self.inner);
            tokio::spawn(async move {
                let _ = inner
                    .io
                    .request(
                        methods::SESSION_DETACH,
                        Some(json!({ "session_id": inner.session_id })),
                        None,
                    )
                    .await;
            });
        }
    }

    /// The connection became ready again.
    pub fn connection_ready(&self) {
        if self.inner.core.lock().expect("core").active {
            self.spawn_attach();
        }
    }

    /// The connection is down.
    pub fn connection_lost(&self) {
        self.inner.voice.clear();
        let mut core = self.inner.core.lock().expect("core");
        core.attach_id += 1;
        core.assembly = None;
        core.held_pending = None;
        core.awaiting_attach = false;
        if matches!(
            core.state.status,
            SessionStatus::Loading | SessionStatus::Live
        ) {
            self.inner
                .commit(&mut core, |s| s.status = SessionStatus::Offline);
        }
    }

    /// Tell the desktop whether the screen is in the foreground (it uses this for notifications).
    pub fn set_foreground(&self, foreground: bool) {
        let live = {
            let mut core = self.inner.core.lock().expect("core");
            core.foreground = foreground;
            if !foreground {
                self.inner.voice.clear();
            }
            core.state.status == SessionStatus::Live
        };
        if live {
            self.inner.send_presence();
        }
    }

    fn spawn_attach(&self) {
        let inner = Arc::clone(&self.inner);
        tokio::spawn(async move { inner.attach().await });
    }

    // -----------------------------------------------------------------------
    // From the desktop (called by `RemoteClient`, public for custom routing)
    // -----------------------------------------------------------------------

    /// A read-only saved tail. Admission still requires a complete snapshot.
    pub fn handle_preview(&self, preview: SessionPreviewParams) {
        let mut core = self.inner.core.lock().expect("core");
        if preview.session_id != self.inner.session_id
            || is_team_approval(&preview.session_id)
            || !core.active
            || !core.awaiting_attach
            || core.mode_conflicted
            || core.cursor.is_some()
            || core.assembly.is_some()
            || core.state.preview.is_some()
            || core.state.status != SessionStatus::Loading
            || core
                .state
                .session_mode
                .is_some_and(|mode| mode != preview.session_mode)
            || preview.messages.is_empty()
            || preview.messages.len() > 200
        {
            return;
        }
        self.inner.commit(&mut core, |s| s.preview = Some(preview));
    }

    /// A `session.snapshot` notification.
    pub fn handle_snapshot(&self, params: SessionSnapshotParams) {
        let session_id = match &params {
            SessionSnapshotParams::Begin { session_id, .. }
            | SessionSnapshotParams::Messages { session_id, .. }
            | SessionSnapshotParams::Records { session_id, .. }
            | SessionSnapshotParams::End { session_id, .. } => session_id,
        };
        if session_id != &self.inner.session_id {
            return;
        }
        let mut core = self.inner.core.lock().expect("core");
        if core.mode_conflicted {
            return;
        }
        match params {
            SessionSnapshotParams::Begin {
                epoch,
                session_mode,
                first_message_index,
                ..
            } => {
                if (is_team_approval(&self.inner.session_id)
                    && (session_mode.is_some() || first_message_index != 0))
                    || core
                        .state
                        .session_mode
                        .zip(session_mode)
                        .is_some_and(|(known, incoming)| known != incoming)
                {
                    self.inner.reject_mode_conflict(&mut core);
                    return;
                }
                core.assembly = Some(Assembly {
                    epoch,
                    session_mode,
                    first: first_message_index,
                    messages: Vec::new(),
                    records: Vec::new(),
                    mode_wait_pages: 0,
                    mode_wait_bytes: 0,
                });
                core.held_pending = None;
                core.mode_base_pages = 0;
                core.mode_base_bytes = 0;
                if let Some(timer) = core.reset_timer.take() {
                    timer.abort();
                }
                self.inner.commit(&mut core, |s| {
                    s.status = SessionStatus::Loading;
                    s.error = None;
                });
            }
            SessionSnapshotParams::Messages { messages, .. } => {
                if is_team_approval(&self.inner.session_id) && !messages.is_empty() {
                    self.inner.reject_mode_conflict(&mut core);
                    return;
                }
                if !self.inner.charge_snapshot_page(&mut core, &messages) {
                    return;
                }
                if let Some(assembly) = &mut core.assembly {
                    assembly.messages.extend(messages);
                }
            }
            SessionSnapshotParams::Records { records, .. } => {
                if is_team_approval(&self.inner.session_id) && !records.is_empty() {
                    self.inner.reject_mode_conflict(&mut core);
                    return;
                }
                if !self.inner.charge_snapshot_page(&mut core, &records) {
                    return;
                }
                if let Some(assembly) = &mut core.assembly {
                    assembly.records.extend(records);
                }
            }
            SessionSnapshotParams::End {
                cursor,
                pending,
                turn,
                controls,
                ..
            } => {
                if !self
                    .inner
                    .charge_snapshot_page(&mut core, &(&pending, &turn, &controls))
                {
                    return;
                }
                let Some(assembly) = core.assembly.as_ref() else {
                    return;
                };
                if assembly.epoch != cursor.epoch {
                    self.inner.resnapshot(&mut core);
                    return;
                }
                let mode = merge_mode(core.state.session_mode, assembly.session_mode)
                    .and_then(|mode| records_mode(mode, &assembly.records, &self.inner.session_id))
                    .and_then(|mode| {
                        held_mode(mode, &core.held, cursor.seq, &self.inner.session_id)
                    });
                let Ok(session_mode) = mode else {
                    self.inner.reject_mode_conflict(&mut core);
                    return;
                };
                let approval = is_team_approval(&self.inner.session_id);
                if approval
                    && (session_mode.is_some()
                        || cursor.seq != 0
                        || !assembly.messages.is_empty()
                        || !assembly.records.is_empty()
                        || !core.held.is_empty()
                        || !approval_pending_only(&pending)
                        || turn.running
                        || turn.turn_id.is_some()
                        || controls.is_some())
                {
                    self.inner.reject_mode_conflict(&mut core);
                    return;
                }
                if core
                    .held_dropped_through
                    .is_some_and(|seq| seq > cursor.seq)
                {
                    self.inner.resnapshot(&mut core);
                    return;
                }
                core.held_dropped_through = None;
                let Some(assembly) = core.assembly.take() else {
                    return;
                };
                let pending = core.held_pending.take().unwrap_or(pending);
                if session_mode.is_none() && !approval {
                    core.mode_base_pages += assembly.mode_wait_pages;
                    core.mode_base_bytes += assembly.mode_wait_bytes;
                } else {
                    core.mode_base_pages = 0;
                    core.mode_base_bytes = 0;
                }
                let mut records = assembly.records;
                records.sort_by_key(|r| r.seq);
                core.seen_turns = records
                    .iter()
                    .filter_map(|r| match &r.record {
                        RemoteRecord::Prompt { turn_id, .. } => Some(*turn_id),
                        _ => None,
                    })
                    .collect();
                if core.cursor.as_ref().map(|c| c.0.epoch.as_str()) != Some(cursor.epoch.as_str()) {
                    self.inner.images.lock().expect("images").clear();
                }
                core.cursor = Some(Cursor(cursor));
                let seen = core.seen_turns.clone();
                let controls = controls.or_else(|| controls_from_records(&records));
                let first = assembly.first;
                let messages = assembly.messages;
                self.inner.replace_base(&mut core, move |s| {
                    s.status = if session_mode.is_some() || approval {
                        SessionStatus::Live
                    } else {
                        SessionStatus::Loading
                    };
                    s.session_mode = session_mode;
                    s.error = None;
                    s.messages = messages.into();
                    s.first_message_index = first;
                    s.records = records;
                    s.pending = pending;
                    s.turn = turn;
                    s.controls = controls;
                    s.has_older = first > 0;
                    s.loading_older = false;
                    s.outgoing
                        .retain(|p| p.turn_id.is_none_or(|t| !seen.contains(&t)));
                });
                if session_mode.is_some() || approval {
                    self.inner.flush_held(&mut core);
                }
                let awaiting = core.awaiting_attach;
                core.snapshot_finished_during_attach = awaiting;
                drop(core);
                if !awaiting {
                    self.inner.send_presence();
                }
            }
        }
    }

    /// A `session.event` notification.
    pub fn handle_event(&self, item: RemoteSeqRecord) {
        let mut core = self.inner.core.lock().expect("core");
        if core.mode_conflicted {
            return;
        }
        if is_team_approval(&self.inner.session_id) {
            self.inner.reject_mode_conflict(&mut core);
            return;
        }
        if core.assembly.is_some()
            || core.awaiting_attach
            || (core.state.status == SessionStatus::Loading && core.state.session_mode.is_none())
        {
            self.inner.hold_event(&mut core, item);
            if !core.mode_conflicted && core.assembly.is_none() && !core.awaiting_attach {
                if let Some(after_seq) = core.cursor.as_ref().map(|cursor| cursor.0.seq) {
                    match held_mode(None, &core.held, after_seq, &self.inner.session_id) {
                        Ok(Some(mode)) => {
                            core.mode_base_pages = 0;
                            core.mode_base_bytes = 0;
                            let pending = core.held_pending.take();
                            self.inner.commit(&mut core, |s| {
                                s.session_mode = Some(mode);
                                s.status = SessionStatus::Live;
                                if let Some(pending) = pending {
                                    s.pending = pending;
                                    s.answered_elsewhere = false;
                                }
                            });
                            self.inner.flush_held(&mut core);
                            drop(core);
                            self.inner.send_presence();
                        }
                        Ok(None) => {}
                        Err(()) => self.inner.reject_mode_conflict(&mut core),
                    }
                }
            }
            return;
        }
        let was_loading = core.state.status == SessionStatus::Loading;
        self.inner.apply_live(&mut core, item);
        let became_live = was_loading && core.state.status == SessionStatus::Live;
        drop(core);
        if became_live {
            self.inner.send_presence();
        }
    }

    /// A `session.pending` notification.
    pub fn handle_pending(&self, pending: RemotePending) {
        let mut core = self.inner.core.lock().expect("core");
        if core.mode_conflicted {
            return;
        }
        if is_team_approval(&self.inner.session_id) && !approval_pending_only(&pending) {
            self.inner.reject_mode_conflict(&mut core);
            return;
        }
        if !self.inner.charge_pending_update(&mut core, &pending) {
            return;
        }
        if self.inner.waiting_for_mode(&core) {
            // Do not enqueue another full clone of a potentially large unknown
            // snapshot for each pending update. Publish the newest one once
            // this session's mode has been confirmed.
            core.held_pending = Some(pending);
            return;
        }
        self.inner.commit(&mut core, |s| {
            s.pending = pending;
            s.answered_elsewhere = false;
        });
    }

    /// A `session.reset` notification: the base changed; a new snapshot follows.
    pub fn handle_reset(&self) {
        let mut core = self.inner.core.lock().expect("core");
        if core.mode_conflicted {
            return;
        }
        core.cursor = None;
        self.inner.images.lock().expect("images").clear();
        core.held.clear();
        core.held_pending = None;
        core.held_mode_bytes = 0;
        core.mode_base_pages = 0;
        core.mode_base_bytes = 0;
        core.held_dropped_through = None;
        core.assembly = None;
        core.seen_turns.clear();
        if let Some(timer) = core.reset_timer.take() {
            timer.abort();
        }
        self.inner.replace_base(&mut core, |s| {
            s.status = SessionStatus::Loading;
            s.preview = None;
            s.messages.clear();
            s.records.clear();
            s.first_message_index = 0;
            s.pending = RemotePending::default();
            s.turn = RemoteTurnState::default();
            s.has_older = false;
            s.loading_older = false;
        });
        let inner = Arc::clone(&self.inner);
        core.reset_timer = Some(tokio::spawn(async move {
            tokio::time::sleep(RESET_SNAPSHOT_WAIT).await;
            let ask = {
                let core = inner.core.lock().expect("core");
                core.active
                    && core.assembly.is_none()
                    && core.state.status == SessionStatus::Loading
            };
            if ask {
                inner.attach().await;
            }
        }));
    }

    /// A `session.closed` notification.
    pub fn handle_closed(&self) {
        let mut core = self.inner.core.lock().expect("core");
        if core.mode_conflicted {
            return;
        }
        core.attach_id += 1;
        self.inner
            .commit(&mut core, |s| s.status = SessionStatus::Closed);
    }

    // -----------------------------------------------------------------------
    // Commands
    // -----------------------------------------------------------------------

    /// Send a prompt. A running turn accepts text only; callers retain rejected
    /// images and file receipts for a later idle turn.
    pub async fn send_prompt(&self, text: &str, images: Vec<ImageRefDto>) -> Result<(), RpcError> {
        self.send_prompt_with_files(text, images, Vec::new()).await
    }

    /// Send already verified file receipts through the usual prompt lifecycle.
    pub async fn send_prompt_with_files(
        &self,
        text: &str,
        images: Vec<ImageRefDto>,
        file_refs: Vec<String>,
    ) -> Result<(), RpcError> {
        let prompt = {
            let mut core = self.inner.core.lock().expect("core");
            require_writable(&core, self.inner.io.connected())?;
            if core.state.turn.running && (!images.is_empty() || !file_refs.is_empty()) {
                return Err(RpcError::new(
                    RemoteErrorCode::Forbidden,
                    "Attachments cannot be sent while a turn is running.",
                ));
            }
            if images.len() > MAX_IMAGE_ATTACHMENTS
                || images
                    .iter()
                    .any(|image| !is_supported_image_media_type(&image.media_type))
                || file_refs.len() > 4
            {
                return Err(RpcError::new(
                    RemoteErrorCode::InvalidParams,
                    "The prompt contains unsupported or too many attachments.",
                ));
            }
            if text.trim().is_empty() && images.is_empty() && file_refs.is_empty() {
                return Ok(());
            }
            let prompt = OutgoingPrompt {
                id: random_id(),
                text: text.to_owned(),
                images,
                file_refs,
                status: OutgoingStatus::Sending,
                turn_id: None,
                error: None,
            };
            self.inner
                .commit(&mut core, |s| s.outgoing.push(prompt.clone()));
            prompt
        };
        self.inner.dispatch_prompt(&prompt).await;
        Ok(())
    }

    /// Send a failed prompt again with the same request id, so the desktop can tell it is a repeat.
    pub async fn retry_prompt(&self, id: &str) -> Result<(), RpcError> {
        let prompt = {
            let mut core = self.inner.core.lock().expect("core");
            require_writable(&core, self.inner.io.connected())?;
            let Some(prompt) = core
                .state
                .outgoing
                .iter()
                .find(|p| p.id == id && p.status == OutgoingStatus::Failed)
                .cloned()
            else {
                return Ok(());
            };
            if core.state.turn.running
                && (!prompt.images.is_empty() || !prompt.file_refs.is_empty())
            {
                return Err(RpcError::new(
                    RemoteErrorCode::Forbidden,
                    "Attachments cannot be sent while a turn is running.",
                ));
            }
            self.inner.update_outgoing(&mut core, id, |p| {
                p.status = OutgoingStatus::Sending;
                p.error = None;
            });
            prompt
        };
        self.inner.dispatch_prompt(&prompt).await;
        Ok(())
    }

    /// Remove a prompt from the outgoing list.
    pub fn dismiss_prompt(&self, id: &str) {
        let mut core = self.inner.core.lock().expect("core");
        self.inner
            .commit(&mut core, |s| s.outgoing.retain(|p| p.id != id));
    }

    /// Voice is a reviewed, single-turn prompt. Unlike a draft in the outbox
    /// it must not retry implicitly after a lost transport receipt.
    pub async fn submit_voice(&self, text: &str) -> Result<u64, RpcError> {
        let text = text.trim();
        {
            let core = self.inner.core.lock().expect("core");
            require_writable(&core, self.inner.io.connected())?;
            let pending = &core.state.pending;
            if core.state.turn.running
                || !pending.permissions.is_empty()
                || !pending.questions.is_empty()
                || !pending.computer_access.is_empty()
                || text.is_empty()
                || text.starts_with('/')
                || text.len() > 8192
            {
                return Err(RpcError::new(
                    RemoteErrorCode::Forbidden,
                    "Voice prompt unavailable.",
                ));
            }
        }
        let params = json!({ "session_id": self.inner.session_id, "client_request_id": random_id(), "text": text });
        let sent = self
            .inner
            .io
            .request(methods::PROMPT_SEND, Some(params), None)
            .await
            .and_then(parse::<PromptSendResult>)?;
        Ok(sent.turn_id)
    }

    /// None means pending. Empty means terminal with no speakable output.
    /// Walk only the active turn, never expose partial text or reasoning.
    pub fn voice_result(&self, turn_id: u64) -> Result<Option<String>, RpcError> {
        use client::protocol::{events::TurnOutcomeDto, message::MessageBlockDto};
        let core = self.inner.core.lock().expect("core");
        require_writable(&core, self.inner.io.connected())?;
        if core.state.turn.running && core.state.turn.turn_id == Some(turn_id) {
            return Ok(None);
        }
        let mut active = false;
        let mut text = String::new();
        for item in &core.state.records {
            if let RemoteRecord::Prompt { turn_id: id, .. } = &item.record {
                if active && *id != turn_id {
                    return Ok(Some(String::new()));
                }
            }
            let RemoteRecord::Event { event, truncated } = &item.record else {
                continue;
            };
            match event.known() {
                Some(ClientEvent::TurnStarted { turn_id: id }) => {
                    if active {
                        return Ok(Some(String::new()));
                    }
                    active = *id == Some(turn_id);
                }
                Some(ClientEvent::MessageComplete { message, .. }) if active => {
                    text.clear();
                    if let Some(message) = message
                        .as_ref()
                        .filter(|m| !*truncated && m.role == "assistant")
                    {
                        for block in &message.blocks {
                            if let MessageBlockDto::Text { text: part } = block {
                                text.push_str(&part.display());
                            }
                        }
                    }
                }
                Some(ClientEvent::TurnEnded { outcome, .. }) if active => {
                    if !matches!(outcome, TurnOutcomeDto::EndTurn) {
                        text.clear();
                    }
                    return Ok(Some(text));
                }
                _ => {}
            }
        }
        Ok(None)
    }

    /// Send a cancellation addressed to the acknowledged host turn only.
    pub async fn cancel_voice(&self, turn_id: u64) -> Result<(), RpcError> {
        {
            let core = self.inner.core.lock().expect("core");
            require_writable(&core, self.inner.io.connected())?;
            if !core.state.turn.running || core.state.turn.turn_id != Some(turn_id) {
                return Err(RpcError::new(
                    RemoteErrorCode::Forbidden,
                    "Voice turn changed.",
                ));
            }
        }
        let params = json!({ "session_id": self.inner.session_id, "turn_id": turn_id });
        self.inner
            .io
            .request(methods::TURN_CANCEL, Some(params), None)
            .await
            .map(drop)
    }

    /// Cancel the running turn.
    pub async fn cancel_turn(&self) -> Result<(), RpcError> {
        let turn_id = {
            let core = self.inner.core.lock().expect("core");
            require_writable(&core, self.inner.io.connected())?;
            core.state.turn.turn_id
        };
        let mut params = json!({ "session_id": self.inner.session_id });
        if let Some(turn_id) = turn_id {
            params["turn_id"] = json!(turn_id);
        }
        self.inner
            .io
            .request(methods::TURN_CANCEL, Some(params), None)
            .await
            .map(drop)
    }

    /// Allow once or deny. Always-allow is not offered from a remote device.
    pub async fn respond_permission(&self, request_id: u64, allow: bool) -> Result<(), RpcError> {
        let decision = if allow {
            PermissionResponseDto::AllowOnce
        } else {
            PermissionResponseDto::Deny
        };
        self.inner
            .answer(
                methods::PERMISSION_RESPOND,
                json!({
                    "session_id": self.inner.session_id,
                    "request_id": request_id,
                    "decision": decision,
                }),
            )
            .await
    }

    /// Answer a question: question text to the chosen label(s) (several joined by ", ").
    pub async fn answer_question(
        &self,
        request_id: u64,
        answers: BTreeMap<String, String>,
    ) -> Result<(), RpcError> {
        self.inner
            .answer(
                methods::QUESTION_ANSWER,
                json!({
                    "session_id": self.inner.session_id,
                    "request_id": request_id,
                    "answers": answers,
                }),
            )
            .await
    }

    /// Dismiss a question.
    pub async fn cancel_question(&self, request_id: u64) -> Result<(), RpcError> {
        self.inner
            .answer(
                methods::QUESTION_CANCEL,
                json!({ "session_id": self.inner.session_id, "request_id": request_id }),
            )
            .await
    }

    /// Change the model.
    pub async fn set_model(&self, model: &str) -> Result<(), RpcError> {
        self.command(
            methods::CONTROLS_SET_MODEL,
            json!({ "session_id": self.inner.session_id, "model": model }),
        )
        .await
    }

    /// Change reasoning.
    pub async fn set_reasoning(&self, selection: &ReasoningSelectionDto) -> Result<(), RpcError> {
        self.command(
            methods::CONTROLS_SET_REASONING,
            json!({ "session_id": self.inner.session_id, "selection": selection }),
        )
        .await
    }

    /// Change the permission mode. `bypassPermissions` is never sent.
    pub async fn set_permission_mode(&self, mode: PermissionModeId) -> Result<(), RpcError> {
        if mode == PermissionModeId::BypassPermissions {
            return Err(RpcError::new(
                RemoteErrorCode::Forbidden,
                "bypassPermissions cannot be set from a remote device",
            ));
        }
        self.command(
            methods::CONTROLS_SET_PERMISSION_MODE,
            json!({ "session_id": self.inner.session_id, "mode": mode }),
        )
        .await
    }

    async fn command(&self, method: &str, params: Value) -> Result<(), RpcError> {
        require_writable(
            &self.inner.core.lock().expect("core"),
            self.inner.io.connected(),
        )?;
        self.inner
            .io
            .request(method, Some(params), None)
            .await
            .map(drop)
    }

    /// Fetch a semantic activity page only while the original attachment is live.
    pub async fn session_activity_page(
        &self,
        after: u64,
    ) -> Result<crate::messages::SessionActivityPage, RpcError> {
        let params = crate::messages::SessionActivityParams {
            session_id: self.inner.session_id.clone(),
            after,
        };
        let page: crate::messages::SessionActivityPage = self
            .attached_activity(methods::SESSION_ACTIVITY, json!(params))
            .await?;
        if !page.covers_after(after) {
            return Err(RpcError::new(
                RemoteErrorCode::Internal,
                "Invalid semantic activity page",
            ));
        }
        Ok(page)
    }

    /// Load only the selected committed result, through the current attachment.
    pub async fn session_activity_preview(
        &self,
        through: u64,
    ) -> Result<crate::messages::SessionActivityPreview, RpcError> {
        let params = crate::messages::SessionActivityPreviewParams {
            session_id: self.inner.session_id.clone(),
            through,
        };
        let preview: crate::messages::SessionActivityPreview = self
            .attached_activity(methods::SESSION_ACTIVITY_PREVIEW, json!(params))
            .await?;
        if !preview.valid() {
            return Err(RpcError::new(
                RemoteErrorCode::Internal,
                "Invalid semantic result preview",
            ));
        }
        Ok(preview)
    }

    async fn attached_activity<T: DeserializeOwned>(
        &self,
        method: &str,
        params: Value,
    ) -> Result<T, RpcError> {
        let attach_id = {
            let core = self.inner.core.lock().expect("core");
            require_writable(&core, self.inner.io.connected())?;
            if !core.active {
                return Err(RpcError::new(
                    RemoteErrorCode::Closed,
                    "Session is detached",
                ));
            }
            core.attach_id
        };
        let body = self.inner.io.request(method, Some(params), None).await?;
        let core = self.inner.core.lock().expect("core");
        require_writable(&core, self.inner.io.connected())?;
        if !core.active || core.attach_id != attach_id {
            return Err(RpcError::new(
                RemoteErrorCode::Closed,
                "Session attachment changed",
            ));
        }
        parse(body)
    }

    /// Fetch the page of messages before the ones held.
    pub async fn load_older(&self) {
        let (first, epoch) = {
            let mut core = self.inner.core.lock().expect("core");
            if require_writable(&core, self.inner.io.connected()).is_err()
                || !core.state.has_older
                || core.state.loading_older
            {
                return;
            }
            let first = core.state.first_message_index;
            let epoch = core.cursor.as_ref().map(|c| c.0.epoch.clone());
            self.inner.commit(&mut core, |s| s.loading_older = true);
            (first, epoch)
        };
        let result = self
            .inner
            .io
            .request(
                methods::SESSION_HISTORY,
                Some(json!({
                    "session_id": self.inner.session_id,
                    "before_index": first,
                    "limit": HISTORY_PAGE,
                })),
                None,
            )
            .await
            .and_then(parse::<SessionHistoryResult>);
        let mut core = self.inner.core.lock().expect("core");
        if core.state.first_message_index != first
            || core.cursor.as_ref().map(|c| c.0.epoch.as_str()) != epoch.as_deref()
            || core.mode_conflicted
        {
            return; // A new snapshot owns the transcript and its paging state now.
        }
        match result {
            Ok(page) => self.inner.commit(&mut core, |s| {
                s.prepend_messages(page.messages.into_iter());
                s.first_message_index = page.first_index;
                s.has_older = page.has_more && page.first_index > 0;
                s.loading_older = false;
            }),
            Err(_) => self.inner.commit(&mut core, |s| s.loading_older = false),
        }
    }

    /// The bytes of an image the desktop keeps, as a `data:` URL; fetched once.
    pub async fn fetch_image(&self, image_ref: &str) -> Result<String, RpcError> {
        self.fetch_image_with_size(image_ref, None).await
    }

    /// The requested representation. Native image libraries cache explicit variants.
    pub async fn fetch_image_with_size(
        &self,
        image_ref: &str,
        size: Option<SessionImageSize>,
    ) -> Result<String, RpcError> {
        const MAX_BASE64: usize = 28 * 1024 * 1024;
        const MAX_CHUNK: usize = 1024 * 1024;
        let epoch = {
            let core = self.inner.core.lock().expect("core");
            require_writable(&core, self.inner.io.connected())?;
            if !image_ref
                .strip_prefix(self.inner.session_id.as_str())
                .is_some_and(|suffix| suffix.starts_with(':'))
            {
                return Err(RpcError::new(
                    RemoteErrorCode::Forbidden,
                    "The image belongs to a different remote session.",
                ));
            }
            if size.is_none() {
                if let Some(url) = self.inner.images.lock().expect("images").get(image_ref) {
                    return Ok(url.clone());
                }
            }
            core.cursor.as_ref().map(|c| c.0.epoch.clone())
        };
        let mut request = ImageGetParams {
            image_ref: image_ref.into(),
            size,
            offset: None,
        };
        let mut data = String::new();
        let mut media_type = None::<String>;
        loop {
            let result: ImageGetResult = parse(
                self.inner
                    .io
                    .request(methods::IMAGE_GET, Some(json!(&request)), None)
                    .await?,
            )?;
            let core = self.inner.core.lock().expect("core");
            if require_writable(&core, self.inner.io.connected()).is_err()
                || core.cursor.as_ref().map(|c| c.0.epoch.as_str()) != epoch.as_deref()
            {
                return Err(RpcError::new(
                    RemoteErrorCode::Closed,
                    "session changed while fetching image",
                ));
            }
            let unpadded = result.base64.trim_end_matches('=');
            let length = data.len() + result.base64.len();
            if !is_supported_image_media_type(&result.media_type)
                || media_type
                    .as_ref()
                    .is_some_and(|mime| mime != &result.media_type)
                || unpadded.is_empty()
                || !unpadded
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
                || result.base64.len() - unpadded.len() > 2
                || length > MAX_BASE64
            {
                return Err(RpcError::new(
                    RemoteErrorCode::Internal,
                    "unsupported image",
                ));
            }
            data.push_str(&result.base64);
            if let Some(next) = result.next_offset {
                if size != Some(SessionImageSize::Original)
                    || next != length
                    || result.base64.len() != MAX_CHUNK
                    || unpadded.len() != MAX_CHUNK
                {
                    return Err(RpcError::new(
                        RemoteErrorCode::Internal,
                        "invalid image range",
                    ));
                }
                request.offset = Some(next);
                media_type = Some(result.media_type);
                continue;
            }
            let url = format!("data:{};base64,{data}", result.media_type);
            if size.is_none() && data.len() <= MAX_CHUNK {
                self.inner
                    .images
                    .lock()
                    .expect("images")
                    .put(image_ref.to_owned(), url.clone());
            }
            return Ok(url);
        }
    }
}

/// Configuration slash commands return a result without a prompt journal entry.
/// Keep this in step with the desktop's `slashRequestEchoes` for remotely allowed commands.
fn prompt_expects_echo(text: &str) -> bool {
    let trimmed = text.trim();
    let mut words = trimmed.split_whitespace();
    match words.next().map(str::to_ascii_lowercase).as_deref() {
        Some("/model" | "/effort") => false,
        Some("/plan") => {
            let request = trimmed["/plan".len()..].trim();
            !request.is_empty() && request != "open" && request != "share"
        }
        _ => true,
    }
}

fn controls_from_records(records: &[RemoteSeqRecord]) -> Option<ConversationControlsDto> {
    let mut controls = None;
    for item in records {
        if let RemoteRecord::Event { event, .. } = &item.record {
            if let Some(ClientEvent::ConversationControlsChanged { controls: c }) = event.known() {
                controls = Some(c.clone());
            }
        }
    }
    controls
}

fn require_writable(core: &Core, connected: bool) -> Result<(), RpcError> {
    if !is_team_approval(&core.state.session_id)
        && connected
        && !core.mode_conflicted
        && core.state.status == SessionStatus::Live
        && core.state.session_mode.is_some()
    {
        Ok(())
    } else {
        Err(RpcError::new(
            RemoteErrorCode::Closed,
            "The remote session does not have a confirmed mode.",
        ))
    }
}

// The desktop reserves this exact namespace for single-use Team approvals.
// The nonce is randomBytes(24).toString("base64url"), hence exactly 32 chars.
fn is_team_approval(session_id: &str) -> bool {
    session_id
        .strip_prefix("team-approval:")
        .is_some_and(|nonce| {
            nonce.len() == 32
                && nonce
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
        })
}

fn approval_pending_only(pending: &RemotePending) -> bool {
    pending.questions.is_empty() && pending.computer_access.is_empty()
}

fn require_permission_response(
    core: &Core,
    connected: bool,
    request_id: u64,
) -> Result<(), RpcError> {
    if is_team_approval(&core.state.session_id)
        && connected
        && !core.mode_conflicted
        && core.state.status == SessionStatus::Live
        && core.state.session_mode.is_none()
        && core.approval_response == ApprovalResponse::Available
        && core
            .state
            .pending
            .permissions
            .iter()
            .any(|permission| permission.request_id == request_id)
    {
        Ok(())
    } else {
        require_writable(core, connected)
    }
}

fn merge_mode(
    known: Option<SessionModeDto>,
    incoming: Option<SessionModeDto>,
) -> Result<Option<SessionModeDto>, ()> {
    if known.zip(incoming).is_some_and(|(a, b)| a != b) {
        Err(())
    } else {
        Ok(known.or(incoming))
    }
}

fn lifecycle_mode(record: &RemoteRecord, owner: &str) -> Option<SessionModeDto> {
    match record {
        RemoteRecord::Event { event, .. } => match event.known() {
            Some(ClientEvent::SessionStarted { session_id, mode })
            | Some(ClientEvent::SessionResumed {
                session_id, mode, ..
            }) if session_id == owner => Some(*mode),
            _ => None,
        },
        _ => None,
    }
}

fn records_mode(
    mut mode: Option<SessionModeDto>,
    records: &[RemoteSeqRecord],
    owner: &str,
) -> Result<Option<SessionModeDto>, ()> {
    for item in records {
        mode = merge_mode(mode, lifecycle_mode(&item.record, owner))?;
    }
    Ok(mode)
}

// Mirror flush_held's ordering and duplicate handling, without advancing the
// cursor or publishing any of a snapshot if one of its held events conflicts.
fn held_mode(
    mut mode: Option<SessionModeDto>,
    records: &[RemoteSeqRecord],
    after_seq: u64,
    owner: &str,
) -> Result<Option<SessionModeDto>, ()> {
    let mut records: Vec<_> = records.iter().collect();
    records.sort_by_key(|item| item.seq);
    let mut last_seq = after_seq;
    for item in records {
        if item.seq > last_seq {
            mode = merge_mode(mode, lifecycle_mode(&item.record, owner))?;
            last_seq = item.seq;
        }
    }
    Ok(mode)
}

// Count the wire representation without allocating a second copy of a large
// record, stopping serialization as soon as the remaining budget is exceeded.
fn bounded_size<T: serde::Serialize + ?Sized>(value: &T, limit: usize) -> Option<usize> {
    struct Counter {
        remaining: usize,
        count: usize,
    }
    impl std::io::Write for Counter {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            if bytes.len() > self.remaining {
                return Err(std::io::Error::other("mode wait budget exceeded"));
            }
            self.remaining -= bytes.len();
            self.count += bytes.len();
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut counter = Counter {
        remaining: limit,
        count: 0,
    };
    serde_json::to_writer(&mut counter, value)
        .ok()
        .map(|_| counter.count)
}

impl SessionInner {
    fn waiting_for_mode(&self, core: &Core) -> bool {
        !is_team_approval(&self.session_id)
            && core.state.session_mode.is_none()
            && core
                .assembly
                .as_ref()
                .is_none_or(|assembly| assembly.session_mode.is_none())
    }

    fn charge_mode_wait<T: serde::Serialize + ?Sized>(
        &self,
        core: &mut Core,
        value: &T,
    ) -> Option<usize> {
        let pages = core.mode_base_pages
            + core.held.len()
            + core
                .assembly
                .as_ref()
                .map_or(0, |assembly| assembly.mode_wait_pages);
        let bytes = core.mode_base_bytes
            + core.held_mode_bytes
            + core
                .assembly
                .as_ref()
                .map_or(0, |assembly| assembly.mode_wait_bytes);
        let size = (pages < MAX_MODE_WAIT_EVENTS)
            .then(|| bounded_size(value, MAX_MODE_WAIT_BYTES.saturating_sub(bytes)))
            .flatten();
        if size.is_none() {
            self.reject_mode_wait_overflow(core);
        }
        size
    }

    fn charge_snapshot_page<T: serde::Serialize + ?Sized>(
        &self,
        core: &mut Core,
        page: &T,
    ) -> bool {
        if core.assembly.is_none() || !self.waiting_for_mode(core) {
            return true;
        }
        let Some(size) = self.charge_mode_wait(core, page) else {
            return false;
        };
        let assembly = core.assembly.as_mut().expect("snapshot assembly");
        assembly.mode_wait_pages += 1;
        assembly.mode_wait_bytes += size;
        true
    }

    fn charge_pending_update(&self, core: &mut Core, pending: &RemotePending) -> bool {
        if !self.waiting_for_mode(core) {
            return true;
        }
        let Some(size) = self.charge_mode_wait(core, pending) else {
            return false;
        };
        core.mode_base_pages += 1;
        core.mode_base_bytes += size;
        true
    }

    fn hold_event(&self, core: &mut Core, item: RemoteSeqRecord) {
        if self.waiting_for_mode(core) {
            let Some(size) = self.charge_mode_wait(core, &item) else {
                return;
            };
            core.held_mode_bytes += size;
        }
        if core.held.len() < MAX_BUFFERED_EVENTS {
            core.held.push(item);
        } else {
            // A later event may have a sparse sequence, so no gap check can
            // repair this loss after we advance the cursor. Start from a new base.
            core.held_dropped_through = Some(
                core.held_dropped_through
                    .map_or(item.seq, |seq| seq.max(item.seq)),
            );
        }
    }

    fn wake_delivery(&self) {
        // The channel carries no payload. Full means the reader is already
        // scheduled and will drain all changes under the same core lock.
        let _ = self.delivery.try_send(());
    }

    fn capture(&self, core: &mut Core, first_listener: u64) -> SessionChange {
        let published = core.queue.published;
        let state = core.visible_snapshot(false);
        let through = if state.session_mode.is_some() || is_team_approval(&state.session_id) {
            (core.state.messages.len(), core.state.records.len())
        } else {
            (0, 0)
        };
        core.queue.published = Some(through);
        core.queue.live = false;
        let (messages, records) = published.unwrap_or_default();
        SessionChange {
            state: Box::new(state),
            replace: published.is_none(),
            older: messages..through.0,
            suffix: records..through.1,
            recipients: first_listener..self.next_listener.load(Ordering::SeqCst),
            bytes: 0,
        }
    }

    fn next_delivery(&self, core: &mut Core) -> Option<SessionChange> {
        let mut change = if let Some(change) = core.queue.pop() {
            change
        } else if let Some(end) = core.queue.resync_before.take() {
            // Announce the gap before rebuilding. Never expose a stale
            // approval as actionable while the screen is resynchronizing.
            let mut state = SessionState::new(&self.session_id);
            state.error = Some(SessionError {
                code: SESSION_DELIVERY_RESYNC.into(),
                message:
                    "Session updates exceeded the display backlog. Reloading the latest state."
                        .into(),
            });
            core.queue.live = true;
            core.queue.published = None;
            return Some(SessionChange {
                state: Box::new(state),
                replace: true,
                older: 0..0,
                suffix: 0..0,
                recipients: 0..end,
                bytes: 0,
            });
        } else if core.queue.live {
            self.capture(core, 0)
        } else {
            return None;
        };
        change.materialize(&core.state);
        Some(change)
    }

    fn enqueue(&self, core: &mut Core, first_listener: u64) {
        if core.queue.resync_before.is_some() {
            return;
        }
        let state = &core.state;
        // Count the variable metadata without allocating a JSON buffer or
        // traversing the transcript. Ordinary live events never enter here.
        let metadata = (
            &state.session_id,
            state
                .error
                .as_ref()
                .map(|error| (&error.code, &error.message)),
            &state.preview,
            &state.controls,
            &state.pending,
            &state.outgoing,
        );
        let fixed = std::mem::size_of::<SessionState>()
            + std::mem::size_of::<SessionChange>()
            + std::mem::size_of_val(state.pending.permissions.as_slice())
            + std::mem::size_of_val(state.pending.questions.as_slice())
            + std::mem::size_of_val(state.pending.computer_access.as_slice())
            + std::mem::size_of_val(state.outgoing.as_slice())
            + state.preview.as_ref().map_or(0, |preview| {
                std::mem::size_of_val(preview.messages.as_slice())
            })
            + state
                .outgoing
                .iter()
                .map(|prompt| {
                    std::mem::size_of_val(prompt.images.as_slice())
                        + std::mem::size_of_val(prompt.file_refs.as_slice())
                })
                .sum::<usize>();
        let bytes = (core.queue.transitions.len() < MAX_DELIVERY_CHANGES)
            .then(|| (MAX_DELIVERY_BYTES - core.queue.bytes).checked_sub(fixed))
            .flatten()
            .and_then(|limit| bounded_size(&metadata, limit));
        let Some(bytes) = bytes else {
            core.queue
                .overflow(self.next_listener.load(Ordering::SeqCst));
            return;
        };
        let mut change = self.capture(core, first_listener);
        change.bytes = fixed + bytes;
        core.queue.bytes += change.bytes;
        core.queue.transitions.push_back(change);
    }

    fn flush_live(&self, core: &mut Core) {
        if core.queue.live {
            self.enqueue(core, 0);
        }
    }

    fn replace_base(&self, core: &mut Core, change: impl FnOnce(&mut SessionState)) {
        self.flush_live(core);
        core.queue
            .freeze(&core.state, self.next_listener.load(Ordering::SeqCst));
        core.queue.published = None;
        self.commit(core, change);
    }

    /// Freeze the preceding record suffix before any non-record transition.
    fn commit(&self, core: &mut Core, change: impl FnOnce(&mut SessionState)) {
        self.flush_live(core);
        let previous_mode = core.state.session_mode;
        change(&mut core.state);
        if core.state.session_mode != previous_mode {
            core.queue.published = None;
        }
        self.finish_change(core);
        if !self.listeners.lock().expect("listeners").is_empty() {
            self.enqueue(core, 0);
            self.wake_delivery();
        }
    }

    fn finish_change(&self, core: &mut Core) {
        if core.state.status != SessionStatus::Live {
            // Reset and revocation must also wake a suspended mobile voice receiver.
            self.voice.clear();
        }
        if core.state.status != SessionStatus::Loading {
            core.state.preview = None;
        }
        if core.approval_response == ApprovalResponse::Consumed {
            core.state.pending.permissions.clear();
        }
    }

    fn update_outgoing(&self, core: &mut Core, id: &str, change: impl FnOnce(&mut OutgoingPrompt)) {
        self.commit(core, |s| {
            if let Some(prompt) = s.outgoing.iter_mut().find(|p| p.id == id) {
                change(prompt);
            }
        });
    }

    fn send_presence(self: &Arc<Self>) {
        let foreground = {
            let core = self.core.lock().expect("core");
            if require_writable(&core, self.io.connected()).is_err() {
                return;
            }
            core.foreground
        };
        let inner = Arc::clone(self);
        tokio::spawn(async move {
            inner
                .io
                .notify(
                    methods::SESSION_PRESENCE,
                    Some(json!({ "session_id": inner.session_id, "foreground": foreground })),
                )
                .await;
        });
    }

    async fn attach(self: &Arc<Self>) {
        while self.attach_once().await {}
    }

    /// One attach; `true` asks for another one without resuming.
    async fn attach_once(self: &Arc<Self>) -> bool {
        let (id, resume, preview) = {
            let mut core = self.core.lock().expect("core");
            if !core.active || core.mode_conflicted || !self.io.connected() {
                return false;
            }
            core.attach_id += 1;
            if let Some(timer) = core.reset_timer.take() {
                timer.abort();
            }
            core.assembly = None;
            core.held.clear();
            core.held_pending = None;
            core.held_mode_bytes = 0;
            core.held_dropped_through = None;
            core.awaiting_attach = true;
            core.snapshot_finished_during_attach = false;
            self.commit(&mut core, |s| {
                s.status = SessionStatus::Loading;
                s.preview = None;
                s.error = None;
            });
            let resume = core
                .cursor
                .as_ref()
                .map(|c| json!({ "epoch": c.0.epoch, "after_seq": c.0.seq }));
            let preview = core.state.session_mode.is_none() && !is_team_approval(&self.session_id);
            (core.attach_id, resume, preview)
        };
        let mut params = json!({ "session_id": self.session_id });
        if let Some(resume) = resume {
            params["resume"] = resume;
        } else if preview {
            params["preview"] = json!(true);
        }
        let result = self
            .io
            .request(methods::SESSION_ATTACH, Some(params), Some(ATTACH_TIMEOUT))
            .await
            .and_then(parse::<SessionAttachResult>);
        let mut core = self.core.lock().expect("core");
        if id != core.attach_id {
            return false;
        }
        core.awaiting_attach = false;
        match result {
            Ok(SessionAttachResult::Delta { epoch, pending }) => {
                if core
                    .held_dropped_through
                    .is_some_and(|seq| core.cursor.as_ref().is_none_or(|cursor| seq > cursor.0.seq))
                {
                    core.cursor = None;
                    core.held.clear();
                    core.held_mode_bytes = 0;
                    core.held_dropped_through = None;
                    return true;
                }
                if core.cursor.as_ref().is_none_or(|c| c.0.epoch != epoch) {
                    // A delta for a base we do not have cannot be applied: start over without resuming.
                    core.cursor = None;
                    return true;
                }
                let after_seq = core.cursor.as_ref().expect("validated cursor").0.seq;
                let mode = held_mode(
                    core.state.session_mode,
                    &core.held,
                    after_seq,
                    &self.session_id,
                );
                let Ok(mode) = mode else {
                    self.reject_mode_conflict(&mut core);
                    return false;
                };
                let pending = core.held_pending.take().unwrap_or(pending);
                if is_team_approval(&self.session_id) && !approval_pending_only(&pending) {
                    self.reject_mode_conflict(&mut core);
                    return false;
                }
                if mode.is_some() {
                    core.mode_base_pages = 0;
                    core.mode_base_bytes = 0;
                }
                self.commit(&mut core, |s| {
                    s.session_mode = mode;
                    s.status = if mode.is_some() || is_team_approval(&s.session_id) {
                        SessionStatus::Live
                    } else {
                        SessionStatus::Loading
                    };
                    s.pending = pending;
                });
                if mode.is_some() || is_team_approval(&self.session_id) {
                    self.flush_held(&mut core);
                }
                drop(core);
                self.send_presence();
            }
            Ok(SessionAttachResult::Snapshot { epoch }) => {
                let complete = core.snapshot_finished_during_attach
                    && core.cursor.as_ref().is_some_and(|c| c.0.epoch == epoch);
                core.snapshot_finished_during_attach = false;
                if complete {
                    let after_seq = core.cursor.as_ref().expect("validated cursor").0.seq;
                    if core.held_dropped_through.is_some_and(|seq| seq > after_seq) {
                        self.resnapshot(&mut core);
                        return false;
                    }
                    let mode = held_mode(
                        core.state.session_mode,
                        &core.held,
                        after_seq,
                        &self.session_id,
                    );
                    let Ok(mode) = mode else {
                        self.reject_mode_conflict(&mut core);
                        return false;
                    };
                    core.held_dropped_through = None;
                    if mode.is_some() || is_team_approval(&self.session_id) {
                        core.mode_base_pages = 0;
                        core.mode_base_bytes = 0;
                        let pending = core.held_pending.take();
                        if core.state.session_mode != mode || pending.is_some() {
                            self.commit(&mut core, |s| {
                                s.session_mode = mode;
                                s.status = SessionStatus::Live;
                                if let Some(pending) = pending {
                                    s.pending = pending;
                                    s.answered_elsewhere = false;
                                }
                            });
                        }
                        self.flush_held(&mut core);
                    }
                }
                drop(core);
                if complete {
                    // The snapshot was complete before the reply was handled.
                    self.send_presence();
                }
            }
            Err(error) => {
                if error.code == RemoteErrorCode::Closed {
                    self.commit(&mut core, |s| s.status = SessionStatus::Offline);
                } else {
                    let failure = session_error(&error);
                    self.commit(&mut core, |s| {
                        s.status = SessionStatus::Error;
                        s.error = Some(failure);
                    });
                }
            }
        }
        false
    }

    fn reject_mode_conflict(&self, core: &mut Core) {
        self.reject_mode(
            core,
            "SESSION_MODE_MISMATCH",
            "The remote session reported a different fixed mode.",
        );
    }

    fn reject_mode_wait_overflow(&self, core: &mut Core) {
        self.reject_mode(
            core,
            "SESSION_MODE_OVERFLOW",
            "Remote session data exceeded the mode confirmation limit.",
        );
    }

    fn reject_mode(&self, core: &mut Core, code: &str, message: &str) {
        core.mode_conflicted = true;
        core.attach_id += 1;
        core.awaiting_attach = false;
        core.assembly = None;
        core.held.clear();
        core.held_pending = None;
        core.held_mode_bytes = 0;
        core.mode_base_pages = 0;
        core.mode_base_bytes = 0;
        core.held_dropped_through = None;
        if let Some(timer) = core.reset_timer.take() {
            timer.abort();
        }
        self.commit(core, |state| {
            state.status = SessionStatus::Error;
            state.loading_older = false;
            state.error = Some(SessionError {
                code: code.into(),
                message: message.into(),
            });
        });
    }

    fn flush_held(&self, core: &mut Core) {
        let mut held = std::mem::take(&mut core.held);
        core.held_mode_bytes = 0;
        held.sort_by_key(|r| r.seq);
        let before = core.cursor.as_ref().map(|cursor| cursor.0.seq);
        for item in held {
            self.apply_live_inner(core, item, false);
        }
        if !core.mode_conflicted && core.cursor.as_ref().map(|cursor| cursor.0.seq) != before {
            // Publishing one consolidated state avoids retaining a full clone of
            // the growing transcript for every record in a buffered burst.
            self.commit(core, |_| {});
        }
    }

    fn resnapshot(self: &Arc<Self>, core: &mut Core) {
        core.attach_id += 1;
        core.awaiting_attach = false;
        core.cursor = None;
        core.assembly = None;
        core.held.clear();
        core.held_pending = None;
        core.held_mode_bytes = 0;
        core.held_dropped_through = None;
        self.commit(core, |s| {
            s.status = SessionStatus::Loading;
            s.error = None;
        });
        if core.active && self.io.connected() {
            let inner = Arc::clone(self);
            tokio::spawn(async move { inner.attach().await });
        }
    }

    fn apply_live(&self, core: &mut Core, item: RemoteSeqRecord) {
        self.apply_live_inner(core, item, true);
    }

    fn apply_live_inner(&self, core: &mut Core, item: RemoteSeqRecord, publish: bool) {
        if core.state.status == SessionStatus::Error {
            return;
        }
        let Some(cursor) = &core.cursor else { return };
        if item.seq <= cursor.0.seq {
            return; // already covered
        }
        let epoch = cursor.0.epoch.clone();
        let session_mode = lifecycle_mode(&item.record, &self.session_id);
        if core
            .state
            .session_mode
            .zip(session_mode)
            .is_some_and(|(known, incoming)| known != incoming)
        {
            self.reject_mode_conflict(core);
            return;
        }
        core.cursor = Some(Cursor(RemoteCursor {
            epoch,
            seq: item.seq,
        }));
        if let RemoteRecord::Prompt { turn_id, .. } = &item.record {
            core.seen_turns.push(*turn_id);
        }
        let apply = move |s: &mut SessionState| {
            if let Some(mode) = session_mode {
                s.session_mode = Some(mode);
                if s.status == SessionStatus::Loading {
                    s.status = SessionStatus::Live;
                }
            }
            match &item.record {
                RemoteRecord::Prompt { turn_id, .. } => {
                    s.outgoing.retain(|p| p.turn_id != Some(*turn_id));
                }
                RemoteRecord::Event { event, .. } => match event.known() {
                    Some(ClientEvent::TurnStarted { turn_id }) => {
                        s.turn = RemoteTurnState {
                            running: true,
                            turn_id: *turn_id,
                        };
                    }
                    Some(ClientEvent::TurnEnded { .. }) => s.turn = RemoteTurnState::default(),
                    Some(ClientEvent::ConversationControlsChanged { controls }) => {
                        s.controls = Some(controls.clone());
                    }
                    Some(ClientEvent::ModelChanged { model, .. }) => {
                        if let Some(controls) = &mut s.controls {
                            controls.qualified_model = model.clone();
                        }
                    }
                    Some(ClientEvent::PermissionModeChanged { mode }) => {
                        if let Some(controls) = &mut s.controls {
                            controls.permission.requested = mode.clone();
                            controls.permission.effective = mode.clone();
                        }
                    }
                    _ => {}
                },
                _ => {}
            }
            s.records.push(item);
        };
        if publish && core.state.status == SessionStatus::Live {
            apply(&mut core.state);
            self.finish_change(core);
            if !core.queue.live
                && core.queue.resync_before.is_none()
                && !self.listeners.lock().expect("listeners").is_empty()
            {
                core.queue.live = true;
                self.wake_delivery();
            }
        } else if publish {
            self.commit(core, apply);
        } else {
            apply(&mut core.state);
        }
    }

    async fn dispatch_prompt(&self, prompt: &OutgoingPrompt) {
        let mut params = json!({
            "session_id": self.session_id,
            "text": prompt.text,
            "client_request_id": prompt.id,
        });
        if !prompt.file_refs.is_empty() {
            params["file_refs"] = json!(prompt.file_refs);
        }
        if !prompt.images.is_empty() {
            params["images"] = json!(prompt.images);
        }
        let result = self
            .io
            .request(methods::PROMPT_SEND, Some(params), None)
            .await
            .and_then(parse::<PromptSendResult>);
        let mut core = self.core.lock().expect("core");
        match result {
            Ok(sent) => {
                if !prompt_expects_echo(&prompt.text) || core.seen_turns.contains(&sent.turn_id) {
                    self.commit(&mut core, |s| s.outgoing.retain(|p| p.id != prompt.id));
                } else {
                    self.update_outgoing(&mut core, &prompt.id, |p| p.turn_id = Some(sent.turn_id));
                }
            }
            Err(error) => {
                let code = error.code.as_str().to_owned();
                self.update_outgoing(&mut core, &prompt.id, |p| {
                    p.status = OutgoingStatus::Failed;
                    p.error = Some(code);
                });
            }
        }
    }

    /// First answer wins: losing the race to another device is not an error, only a quiet note.
    async fn answer(self: &Arc<Self>, method: &str, params: Value) -> Result<(), RpcError> {
        let reservation = {
            let mut core = self.core.lock().expect("core");
            if method == methods::PERMISSION_RESPOND {
                let request_id = params
                    .get("request_id")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| {
                        RpcError::new(RemoteErrorCode::Closed, "permission is unavailable")
                    })?;
                require_permission_response(&core, self.io.connected(), request_id)?;
                if is_team_approval(&self.session_id) {
                    core.approval_response = ApprovalResponse::InFlight;
                    Some(ApprovalReservation {
                        inner: Arc::clone(self),
                        armed: true,
                    })
                } else {
                    None
                }
            } else {
                require_writable(&core, self.io.connected())?;
                None
            }
        };
        if let Some(reservation) = reservation {
            // The caller may cancel after the RPC has been sent. Keep its
            // reservation until the transport resolves, because cancelling a
            // local response waiter does not cancel the host's request.
            let inner = Arc::clone(self);
            let method = method.to_owned();
            return tokio::spawn(async move {
                inner
                    .finish_answer(&method, params, Some(reservation))
                    .await
            })
            .await
            .unwrap_or_else(|_| {
                Err(RpcError::new(
                    RemoteErrorCode::Closed,
                    "permission response task failed",
                ))
            });
        }
        self.finish_answer(method, params, None).await
    }

    async fn finish_answer(
        &self,
        method: &str,
        params: Value,
        reservation: Option<ApprovalReservation>,
    ) -> Result<(), RpcError> {
        match self.io.request(method, Some(params), None).await {
            Ok(_) => {
                if let Some(mut reservation) = reservation {
                    reservation.consume(false);
                }
                Ok(())
            }
            Err(error) if error.code == RemoteErrorCode::NotPending => {
                if let Some(mut reservation) = reservation {
                    reservation.consume(true);
                } else {
                    let mut core = self.core.lock().expect("core");
                    self.commit(&mut core, |s| s.answered_elsewhere = true);
                }
                Ok(())
            }
            Err(error) => {
                if let Some(mut reservation) = reservation {
                    if matches!(
                        error.code,
                        RemoteErrorCode::Timeout
                            | RemoteErrorCode::Closed
                            | RemoteErrorCode::Internal
                    ) {
                        // Delivery may already have occurred. Do not permit an
                        // opposite answer merely because the reply was lost.
                        reservation.consume(false);
                    } else {
                        reservation.release();
                    }
                }
                Err(error)
            }
        }
    }
}

/// A failed request may be retried; a delivered answer consumes the
/// capability even if a stale snapshot later repeats its pending request.
struct ApprovalReservation {
    inner: Arc<SessionInner>,
    armed: bool,
}

impl ApprovalReservation {
    fn release(&mut self) {
        let mut core = self.inner.core.lock().expect("core");
        if core.approval_response == ApprovalResponse::InFlight {
            core.approval_response = ApprovalResponse::Available;
        }
        self.armed = false;
    }

    fn consume(&mut self, answered_elsewhere: bool) {
        let mut core = self.inner.core.lock().expect("core");
        core.approval_response = ApprovalResponse::Consumed;
        self.inner.commit(&mut core, |state| {
            if answered_elsewhere {
                state.answered_elsewhere = true;
            }
        });
        self.armed = false;
    }
}

impl Drop for ApprovalReservation {
    fn drop(&mut self) {
        if self.armed {
            let mut core = self
                .inner
                .core
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            if core.approval_response == ApprovalResponse::InFlight {
                // Task failure leaves delivery unknown, so fail closed.
                core.approval_response = ApprovalResponse::Consumed;
                self.inner.commit(&mut core, |_| {});
            }
        }
    }
}

// ---------------------------------------------------------------------------
// RemoteClient
// ---------------------------------------------------------------------------

/// Hears about the list of shared sessions, the Bots and the chats of the Bots
/// a screen shows. Must not block.
pub trait RemoteClientListener: Send + Sync {
    /// The list changed (`None` until the first list arrives).
    fn on_sessions(&self, sessions: &[RemoteSessionSummary]);
    /// The computer's Bots changed, or it turned out not to know Bots.
    fn on_bots(&self, _state: &BotsState) {}
    /// The chats of a Bot that a screen shows changed.
    fn on_bot_threads(&self, _bot_id: &str, _state: &BotThreadsState) {}
}

fn clean_summary(mut summary: RemoteSessionSummary) -> RemoteSessionSummary {
    summary.title = display_text(&summary.title, 120);
    summary.project_label = display_text(&summary.project_label, 60);
    summary.model = summary.model.map(|m| display_text(&m, 80));
    summary
}

struct ClientInner {
    io: Arc<dyn SessionIo>,
    sessions: Mutex<Option<Vec<RemoteSessionSummary>>>,
    controllers: Mutex<HashMap<String, SessionController>>,
    listeners: Mutex<Vec<(u64, Arc<dyn RemoteClientListener>)>>,
    next_listener: AtomicU64,
    /// Bumped on an explicit refresh (`ready`) before the cached list is cleared.
    /// A `models()` RPC that started under an older epoch must not be stored or
    /// returned: the connection was refreshed while it was in flight.
    models_epoch: AtomicU64,
    models: tokio::sync::Mutex<Option<ModelsListResult>>,
    bots: bots::BotsHub,
}

impl ClientInner {
    /// The listeners now, to be called without a lock held.
    fn hearers(&self) -> Vec<Arc<dyn RemoteClientListener>> {
        self.listeners
            .lock()
            .expect("listeners")
            .iter()
            .map(|(_, l)| Arc::clone(l))
            .collect()
    }
}

/// Everything above one connection that the screens share: the list of shared
/// sessions, the Bots and their chats, the per-session controllers (kept so a
/// session's `(epoch, seq)` survives going back to the list and a reconnect), and
/// the routing of host notifications to them. Cheap to clone.
#[derive(Clone)]
pub struct RemoteClient {
    inner: Arc<ClientInner>,
}

impl std::fmt::Debug for RemoteClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RemoteClient").finish_non_exhaustive()
    }
}

struct Router(Weak<ClientInner>);

impl ConnectionListener for Router {
    fn on_state(&self, state: &ConnectionState) {
        let Some(inner) = self.0.upgrade() else {
            return;
        };
        if state.phase != ConnectionPhase::Ready {
            let controllers: Vec<SessionController> = inner
                .controllers
                .lock()
                .expect("controllers")
                .values()
                .cloned()
                .collect();
            for controller in controllers {
                controller.connection_lost();
            }
        }
    }

    fn on_ready(&self) {
        let Some(inner) = self.0.upgrade() else {
            return;
        };
        RemoteClient { inner }.ready();
    }

    fn on_notification(&self, method: &str, params: &Value) {
        let Some(inner) = self.0.upgrade() else {
            return;
        };
        RemoteClient { inner }.route(method, params);
    }
}

impl RemoteClient {
    /// A client over any [`SessionIo`].
    pub fn new(io: Arc<dyn SessionIo>) -> Self {
        Self {
            inner: Arc::new(ClientInner {
                io,
                sessions: Mutex::new(None),
                controllers: Mutex::new(HashMap::new()),
                listeners: Mutex::new(Vec::new()),
                next_listener: AtomicU64::new(1),
                models_epoch: AtomicU64::new(0),
                models: tokio::sync::Mutex::new(None),
                bots: bots::BotsHub::default(),
            }),
        }
    }

    /// A client over a connection, registered as one of its listeners.
    pub fn for_connection(connection: &ViewerConnection) -> Self {
        let client = Self::new(Arc::new(connection.clone()));
        connection.add_listener(Arc::new(Router(Arc::downgrade(&client.inner))));
        client
    }

    /// The listener to register with the connection when it was not built with
    /// [`for_connection`](Self::for_connection).
    pub fn connection_listener(&self) -> Arc<dyn ConnectionListener> {
        Arc::new(Router(Arc::downgrade(&self.inner)))
    }

    /// The shared sessions; `None` until the first list arrives.
    pub fn sessions(&self) -> Option<Vec<RemoteSessionSummary>> {
        self.inner.sessions.lock().expect("sessions").clone()
    }

    /// Register a listener of the list.
    pub fn add_listener(&self, listener: Arc<dyn RemoteClientListener>) -> u64 {
        let id = self.inner.next_listener.fetch_add(1, Ordering::SeqCst);
        self.inner
            .listeners
            .lock()
            .expect("listeners")
            .push((id, listener));
        id
    }

    /// Unregister a listener.
    pub fn remove_listener(&self, id: u64) {
        self.inner
            .listeners
            .lock()
            .expect("listeners")
            .retain(|(i, _)| *i != id);
    }

    /// The controller for a session, created on first use and kept.
    pub fn session(&self, session_id: &str) -> SessionController {
        self.inner
            .controllers
            .lock()
            .expect("controllers")
            .entry(session_id.to_owned())
            .or_insert_with(|| SessionController::new(session_id, Arc::clone(&self.inner.io)))
            .clone()
    }

    /// The name of the Bot that handed over the prompt of turn `turn_id` in a
    /// session this client holds, when the prompt came from a Bot and the Bot gave
    /// a name; see [`SessionController::prompt_bot_name`].
    pub fn prompt_bot_name(&self, session_id: &str, turn_id: u64) -> Option<String> {
        let controller = self
            .inner
            .controllers
            .lock()
            .expect("controllers")
            .get(session_id)
            .cloned()?;
        controller.prompt_bot_name(turn_id)
    }

    /// The models the desktop offers; asked once per connection.
    pub async fn models(&self) -> Result<ModelsListResult, RpcError> {
        loop {
            let epoch = {
                let cache = self.inner.models.lock().await;
                if let Some(models) = cache.as_ref() {
                    return Ok(models.clone());
                }
                self.inner.models_epoch.load(Ordering::Acquire)
            };
            let fetched: ModelsListResult = parse(
                self.inner
                    .io
                    .request(methods::MODELS_LIST, Some(json!({})), None)
                    .await?,
            )?;
            let mut cache = self.inner.models.lock().await;
            if self.inner.models_epoch.load(Ordering::Acquire) != epoch {
                // `ready` cleared the cache while this RPC was in flight.
                continue;
            }
            if let Some(models) = cache.as_ref() {
                return Ok(models.clone());
            }
            *cache = Some(fetched.clone());
            return Ok(fetched);
        }
    }

    fn publish(&self, sessions: Vec<RemoteSessionSummary>) {
        let sessions: Vec<RemoteSessionSummary> = sessions.into_iter().map(clean_summary).collect();
        *self.inner.sessions.lock().expect("sessions") = Some(sessions.clone());
        for listener in self.inner.hearers() {
            listener.on_sessions(&sessions);
        }
    }

    fn ready(&self) {
        let client = self.clone();
        tokio::spawn(async move {
            let mut cache = client.inner.models.lock().await;
            client.inner.models_epoch.fetch_add(1, Ordering::AcqRel);
            *cache = None;
            drop(cache);
            if let Ok(value) = client
                .inner
                .io
                .request(methods::SESSIONS_WATCH, Some(json!({})), None)
                .await
            {
                if let Ok(result) = serde_json::from_value::<SessionsListResult>(value) {
                    client.publish(result.sessions);
                }
            }
        });
        self.bots_ready();
        let controllers: Vec<SessionController> = self
            .inner
            .controllers
            .lock()
            .expect("controllers")
            .values()
            .cloned()
            .collect();
        for controller in controllers {
            controller.connection_ready();
        }
    }

    fn route(&self, method: &str, params: &Value) {
        if method == methods::SESSIONS_CHANGED {
            if let Ok(changed) = SessionsChangedParams::deserialize(params) {
                self.publish(changed.sessions);
            }
            return;
        }
        if method == methods::BOTS_CHANGED {
            self.bots_changed(params);
            return;
        }
        let Some(session_id) = params.get("session_id").and_then(Value::as_str) else {
            return;
        };
        let controller = self
            .inner
            .controllers
            .lock()
            .expect("controllers")
            .get(session_id)
            .cloned();
        let Some(controller) = controller else { return };
        match method {
            "bot.voice.event" => controller.inner.voice.deliver(params),
            methods::SESSION_PREVIEW => {
                if let Ok(preview) = SessionPreviewParams::deserialize(params) {
                    controller.handle_preview(preview);
                }
            }
            methods::SESSION_SNAPSHOT => {
                if let Ok(snapshot) = SessionSnapshotParams::from_wire(params) {
                    controller.handle_snapshot(snapshot);
                }
            }
            methods::SESSION_EVENT => {
                if let Ok(event) = crate::messages::SessionEventParams::from_wire(params) {
                    controller.handle_event(RemoteSeqRecord {
                        seq: event.seq,
                        record: event.record,
                    });
                }
            }
            methods::SESSION_PENDING => {
                if let Ok(pending) = crate::messages::SessionPendingParams::deserialize(params) {
                    controller.handle_pending(pending.pending);
                }
            }
            methods::SESSION_RESET => controller.handle_reset(),
            methods::SESSION_CLOSED => controller.handle_closed(),
            _ => {}
        }
    }

    /// Detach every session and stop keeping the chats of Bots current (the
    /// screens are gone).
    pub fn dispose(&self) {
        let controllers: Vec<SessionController> = self
            .inner
            .controllers
            .lock()
            .expect("controllers")
            .values()
            .cloned()
            .collect();
        for controller in controllers {
            controller.deactivate();
        }
        self.bots_dispose();
    }
}
