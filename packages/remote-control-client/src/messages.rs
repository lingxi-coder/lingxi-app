//! Parameter and result types of the `lingxi-rc/1` RPC methods, and the
//! [`RemoteRecord`] union that carries session content. They mirror
//! `packages/bridge-client/src/remote/messages.ts` field for field (snake_case);
//! `ClientEvent` and the DTOs it uses come from the pinned `client-protocol`.

use std::collections::BTreeMap;

use client::protocol::ask_user_question::AskUserQuestionRequestDto;
use client::protocol::commands::ImageRefDto;
use client::protocol::computer_access::ComputerAccessRequestDto;
use client::protocol::controls::{ConversationControlsDto, ReasoningSelectionDto};
use client::protocol::listings::{ModelDetailsDto, SessionModeDto};
use client::protocol::message::MessageDto;
use client::protocol::permission::{PermissionRequest, PermissionResponseDto};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::decode::{decode_client_event_ref, DecodedEvent};
use crate::media::RemoteMediaCapabilities;
use crate::signaling::DevicePlatform;

/// Method names of the protocol.
pub mod methods {
    /// Viewer request: the handshake.
    pub const INITIALIZE: &str = "initialize";
    /// Host notification: the pending device was approved.
    pub const AUTH_APPROVED: &str = "auth.approved";
    /// Host notification: the user said no.
    pub const AUTH_DENIED: &str = "auth.denied";
    /// Viewer request: the list of remote-enabled sessions.
    pub const SESSIONS_LIST: &str = "sessions.list";
    /// Viewer request: the list, then `sessions.changed` updates.
    pub const SESSIONS_WATCH: &str = "sessions.watch";
    /// Host notification: the full session list changed.
    pub const SESSIONS_CHANGED: &str = "sessions.changed";
    /// Viewer request: attach to a session.
    pub const SESSION_ATTACH: &str = "session.attach";
    /// Host notification: an optional, read-only first page before attachment.
    pub const SESSION_PREVIEW: &str = "session.preview";
    /// Host notification: a snapshot page.
    pub const SESSION_SNAPSHOT: &str = "session.snapshot";
    /// Host notification: the next record.
    pub const SESSION_EVENT: &str = "session.event";
    /// Host notification: the pending set changed.
    pub const SESSION_PENDING: &str = "session.pending";
    /// Host notification: the base changed; a fresh snapshot follows.
    pub const SESSION_RESET: &str = "session.reset";
    /// Host notification: the session is no longer shared.
    pub const SESSION_CLOSED: &str = "session.closed";
    /// Viewer request: leave a session.
    pub const SESSION_DETACH: &str = "session.detach";
    /// Viewer notification: foreground state of a session.
    pub const SESSION_PRESENCE: &str = "session.presence";
    /// Viewer request: older messages.
    pub const SESSION_HISTORY: &str = "session.history";
    /// Bounded semantic activity positions of an attached session.
    pub const SESSION_ACTIVITY: &str = "session.activity";
    /// Explicit, text-only preview of a committed result.
    pub const SESSION_ACTIVITY_PREVIEW: &str = "session.activityPreview";
    /// Viewer request: fetch an image.
    pub const IMAGE_GET: &str = "image.get";
    /// Viewer request: send a prompt.
    pub const PROMPT_SEND: &str = "prompt.send";
    /// Viewer request: cancel the running turn.
    pub const TURN_CANCEL: &str = "turn.cancel";
    /// Viewer request: answer a permission request.
    pub const PERMISSION_RESPOND: &str = "permission.respond";
    /// Viewer request: answer a question.
    pub const QUESTION_ANSWER: &str = "question.answer";
    /// Viewer request: dismiss a question.
    pub const QUESTION_CANCEL: &str = "question.cancel";
    /// Viewer request: change the model.
    pub const CONTROLS_SET_MODEL: &str = "controls.set_model";
    /// Viewer request: change reasoning/effort.
    pub const CONTROLS_SET_REASONING: &str = "controls.set_reasoning";
    /// Viewer request: change the permission mode.
    pub const CONTROLS_SET_PERMISSION_MODE: &str = "controls.set_permission_mode";
    /// Viewer request: list models.
    pub const MODELS_LIST: &str = "models.list";
    /// Viewer request (Bot-aware viewers only): the Bots with Remote Control on.
    pub const BOTS_LIST: &str = "bots.list";
    /// Viewer request (Bot-aware viewers only): the list, then `bots.changed` updates.
    pub const BOTS_WATCH: &str = "bots.watch";
    /// Host notification (Bot-aware viewers only): the full Bot list changed.
    pub const BOTS_CHANGED: &str = "bots.changed";
    /// Viewer request (Bot-aware viewers only): the chats of one Bot.
    pub const BOT_THREADS_LIST: &str = "bot.threads.list";
    /// Viewer request (Bot-aware viewers only): start a new chat of a Bot.
    pub const BOT_THREAD_CREATE: &str = "bot.thread.create";
    /// Viewer request (Bot-aware viewers only): the folders a Bot works in, the
    /// desktop's projects it can be given, and what it asked for.
    pub const BOT_WORKSPACES_LIST: &str = "bot.workspaces.list";
    /// The folders of a remote-enabled Bot's configurable scheduled tasks.
    pub const BOT_ROUTINES_LIST: &str = "bot.routines.list";
    /// Bind a scheduled task to a folder the Bot has already been granted.
    pub const BOT_ROUTINE_SET_WORKSPACE: &str = "bot.routine.set_workspace";
    /// Viewer request (Bot-aware viewers only): give a Bot one of the desktop's projects.
    pub const BOT_WORKSPACE_ADD: &str = "bot.workspace.add";
    /// Viewer request (Bot-aware viewers only): change how far a Bot may go in a folder.
    pub const BOT_WORKSPACE_SET_MODE: &str = "bot.workspace.set_mode";
    /// Viewer request (Bot-aware viewers only): take a folder away from a Bot.
    pub const BOT_WORKSPACE_REMOVE: &str = "bot.workspace.remove";
    /// Viewer request (Bot-aware viewers only): answer a folder a Bot asked for.
    pub const BOT_WORKSPACE_REQUEST_DECIDE: &str = "bot.workspace.request.decide";
}

// ---------------------------------------------------------------------------
// Handshake
// ---------------------------------------------------------------------------

/// Name and build of the viewer app, sent in `initialize`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteAppInfo {
    /// App version.
    pub version: String,
    /// What kind of app.
    pub platform: DevicePlatform,
    /// Explicitly declared Remote Control media support, when implemented by
    /// this viewer build. Approval and platform alone never imply support.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_capabilities: Option<RemoteMediaCapabilities>,
    /// Protocol extensions this viewer understands, such as
    /// [`REMOTE_FEATURE_BOTS`](crate::version::REMOTE_FEATURE_BOTS). The host
    /// sends nothing an extension adds to a viewer that did not declare it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub features: Option<Vec<String>>,
}

/// The desktop, as described to an approved viewer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteHostInfo {
    /// Display name of the computer.
    pub name: String,
    /// Operating-system family; the same value as `HostRecord.platform`.
    pub platform: String,
    /// Desktop app version.
    pub app_version: String,
}

/// `initialize`: the first request on every connection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InitializeParams {
    /// `REMOTE_PROTOCOL_MAJOR`; a different major is answered with `upgrade_required`.
    pub protocol: u32,
    /// Major of the viewer's `ClientEvent` decoder.
    pub client_protocol_version: u32,
    /// The viewer app.
    pub app: RemoteAppInfo,
    /// Push registration of this install, so the host can address and exclude it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub push_installation_id: Option<String>,
}

/// Answer to `initialize`. A device the desktop has not approved gets
/// `pending_approval`, and until it is approved every method except `initialize`
/// and `ping` fails with `not_approved`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum InitializeResult {
    /// The device is known and approved.
    Approved {
        /// The desktop.
        host: RemoteHostInfo,
    },
    /// The user must confirm the pairing code on the desktop.
    PendingApproval {
        /// The six-digit code the desktop shows.
        pairing_code: String,
    },
}

/// `auth.approved` (host to viewer): the pending device was approved.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuthApprovedParams {
    /// The desktop.
    pub host: RemoteHostInfo,
}

/// `auth.denied` (host to viewer): the user said no; the host closes the connection after it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuthDeniedParams {
    /// Why (e.g. `denied`, `revoked`, `disabled`).
    pub reason: String,
}

// ---------------------------------------------------------------------------
// Session list
// ---------------------------------------------------------------------------

/// Where a remote-enabled session stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemoteSessionStatus {
    /// A turn is running.
    Running,
    /// Waiting for a decision.
    RequiresAction,
    /// Open and idle.
    Idle,
    /// Not loaded.
    Dormant,
}

/// What a session is waiting on while `requires_action`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemotePendingAction {
    /// A permission request.
    Permission,
    /// A question.
    Question,
    /// Computer access (display only).
    ComputerAccess,
}

/// One remote-enabled session in `sessions.list` / `sessions.changed`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteSessionSummary {
    /// Content-free activity projection supplied by a compatible source host.
    #[serde(
        rename = "activityJson",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub activity_json: Option<String>,
    /// Session id.
    pub session_id: String,
    /// Title.
    pub title: String,
    /// Basename of the project directory.
    pub project_label: String,
    /// Status.
    pub status: RemoteSessionStatus,
    /// What it waits on, if anything.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_action: Option<RemotePendingAction>,
    /// Active model.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Number of viewers attached right now.
    #[serde(default)]
    pub viewers: u32,
    /// The Bot this chat belongs to; set only in `bot.threads.list`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<String>,
}

/// `sessions.list` / `sessions.watch` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionsListResult {
    /// The sessions.
    pub sessions: Vec<RemoteSessionSummary>,
}

/// `sessions.changed` (host to viewer): always the full list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionsChangedParams {
    /// The sessions.
    pub sessions: Vec<RemoteSessionSummary>,
}

// ---------------------------------------------------------------------------
// Session content
// ---------------------------------------------------------------------------

/// A position in a session's record stream: `epoch` identifies the base, `seq`
/// counts records after it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteCursor {
    /// `runtimeId` plus the sequence of the base event; a new base is a new epoch.
    pub epoch: String,
    /// Sequence of the last record applied.
    pub seq: u64,
}

/// An image the host keeps and the viewer fetches with `image.get`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteImageRef {
    /// The reference to pass to `image.get`.
    #[serde(rename = "ref")]
    pub image_ref: String,
    /// MIME type.
    pub media_type: String,
}

/// Who started a prompt.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemotePromptOrigin {
    /// Typed on the desktop.
    Desktop,
    /// Sent from a remote device.
    Device,
    /// A scheduled run.
    Scheduled,
    /// A task another Bot handed over. The host sends it only to a viewer that
    /// declared [`REMOTE_FEATURE_BOTS`](crate::version::REMOTE_FEATURE_BOTS);
    /// any other viewer is sent `scheduled`.
    Bot,
}

/// One entry of a session's record stream. Prompts are records of their own
/// because the engine's event stream does not contain the user's prompts.
#[derive(Debug, Clone, PartialEq)]
pub enum RemoteRecord {
    /// An engine event, passed through the host's remote filter.
    Event {
        /// The event (or a placeholder when this client cannot decode it).
        event: DecodedEvent,
        /// Large fields were cut.
        truncated: bool,
    },
    /// A user prompt, from the host's prompt journal.
    Prompt {
        /// Turn id.
        turn_id: u64,
        /// Prompt text.
        text: String,
        /// Attached images.
        images: Vec<RemoteImageRef>,
        /// Who sent it.
        origin: RemotePromptOrigin,
        /// Name of the sending device when `origin` is `device`.
        device_name: Option<String>,
        /// Name of the sending Bot when `origin` is `bot`.
        from_bot_name: Option<String>,
    },
    /// A permission request.
    PermissionRequest {
        /// The request.
        request: PermissionRequest,
    },
    /// Shown only; computer access can be granted on the desktop alone.
    ComputerAccessRequest {
        /// The request.
        request: ComputerAccessRequestDto,
    },
    /// An event too large to send (over 1 MiB).
    Omitted {
        /// The omitted event's type.
        event_type: Option<String>,
        /// Its size.
        size_bytes: Option<u64>,
    },
    /// A record type a newer host sends that this client does not know.
    Unsupported {
        /// The record's `type` tag.
        record_type: String,
    },
}

impl<'de> Deserialize<'de> for RemoteRecord {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Self::from_wire(&Value::deserialize(deserializer)?).map_err(serde::de::Error::custom)
    }
}

// Read each field through serde_json directly, retaining RawValue support.
fn required<'a>(object: &'a Value, name: &str) -> Result<&'a Value, serde_json::Error> {
    object
        .get(name)
        .ok_or_else(|| serde::de::Error::custom(format!("missing {name}")))
}

fn field<T: serde::de::DeserializeOwned>(
    object: &Value,
    name: &str,
) -> Result<T, serde_json::Error> {
    T::deserialize(required(object, name)?)
}

fn optional<T: serde::de::DeserializeOwned>(
    object: &Value,
    name: &str,
) -> Result<Option<T>, serde_json::Error> {
    object
        .get(name)
        .filter(|value| !value.is_null())
        .map(T::deserialize)
        .transpose()
}

impl RemoteRecord {
    fn from_wire(object: &Value) -> Result<Self, serde_json::Error> {
        use serde::de::Error;
        if !object.is_object() {
            return Err(serde_json::Error::custom("record is not an object"));
        }
        let record_type = object
            .get("type")
            .and_then(Value::as_str)
            .ok_or_else(|| serde_json::Error::custom("record has no type"))?;
        Ok(match record_type {
            "event" => Self::Event {
                event: decode_client_event_ref(required(object, "event")?),
                truncated: optional::<bool>(object, "truncated")?.unwrap_or(false),
            },
            "prompt" => Self::Prompt {
                turn_id: field(object, "turn_id")?,
                text: field(object, "text")?,
                images: optional(object, "images")?.unwrap_or_default(),
                origin: field(object, "origin")?,
                device_name: optional(object, "device_name")?,
                from_bot_name: optional(object, "from_bot_name")?,
            },
            "permission_request" => Self::PermissionRequest {
                request: field(object, "request")?,
            },
            "computer_access_request" => Self::ComputerAccessRequest {
                request: field(object, "request")?,
            },
            "omitted" => Self::Omitted {
                event_type: optional(object, "event_type")?,
                size_bytes: optional(object, "size_bytes")?,
            },
            _ => Self::Unsupported {
                record_type: record_type.to_owned(),
            },
        })
    }
}

impl Serialize for RemoteRecord {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        match self {
            Self::Event { event, truncated } => {
                let mut map = serializer.serialize_map(None)?;
                map.serialize_entry("type", "event")?;
                map.serialize_entry("event", event)?;
                if *truncated {
                    map.serialize_entry("truncated", &true)?;
                }
                map.end()
            }
            Self::Prompt {
                turn_id,
                text,
                images,
                origin,
                device_name,
                from_bot_name,
            } => {
                let mut map = serializer.serialize_map(None)?;
                map.serialize_entry("type", "prompt")?;
                map.serialize_entry("turn_id", turn_id)?;
                map.serialize_entry("text", text)?;
                if !images.is_empty() {
                    map.serialize_entry("images", images)?;
                }
                map.serialize_entry("origin", origin)?;
                if let Some(name) = device_name {
                    map.serialize_entry("device_name", name)?;
                }
                if let Some(name) = from_bot_name {
                    map.serialize_entry("from_bot_name", name)?;
                }
                map.end()
            }
            Self::PermissionRequest { request } => {
                let mut map = serializer.serialize_map(Some(2))?;
                map.serialize_entry("type", "permission_request")?;
                map.serialize_entry("request", request)?;
                map.end()
            }
            Self::ComputerAccessRequest { request } => {
                let mut map = serializer.serialize_map(Some(2))?;
                map.serialize_entry("type", "computer_access_request")?;
                map.serialize_entry("request", request)?;
                map.end()
            }
            Self::Omitted {
                event_type,
                size_bytes,
            } => {
                let mut map = serializer.serialize_map(None)?;
                map.serialize_entry("type", "omitted")?;
                if let Some(t) = event_type {
                    map.serialize_entry("event_type", t)?;
                }
                if let Some(n) = size_bytes {
                    map.serialize_entry("size_bytes", n)?;
                }
                map.end()
            }
            Self::Unsupported { record_type } => {
                let mut map = serializer.serialize_map(Some(1))?;
                map.serialize_entry("type", record_type)?;
                map.end()
            }
        }
    }
}

/// A record with its position in the stream.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RemoteSeqRecord {
    /// Position.
    pub seq: u64,
    /// The record.
    pub record: RemoteRecord,
}

/// Everything the session is waiting for an answer to; always the complete set.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct RemotePending {
    /// Permission requests.
    #[serde(default)]
    pub permissions: Vec<PermissionRequest>,
    /// Questions.
    #[serde(default)]
    pub questions: Vec<AskUserQuestionRequestDto>,
    /// Display only.
    #[serde(default)]
    pub computer_access: Vec<ComputerAccessRequestDto>,
}

/// Whether a turn is running.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct RemoteTurnState {
    /// A turn is running.
    pub running: bool,
    /// Its id, when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<u64>,
}

/// What the viewer already has, so the host can answer with a delta.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResumeCursor {
    /// The epoch the viewer's state belongs to.
    pub epoch: String,
    /// The last sequence the viewer applied.
    pub after_seq: u64,
}

/// `session.attach` (request).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionAttachParams {
    /// Session id.
    pub session_id: String,
    /// Resume point.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume: Option<ResumeCursor>,
}

/// A saved tail shown while the engine completes a fresh attach.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionPreviewParams {
    /// Session id.
    pub session_id: String,
    /// A provisional display mode.
    pub session_mode: SessionModeDto,
    /// Recent history for display.
    pub messages: Vec<MessageDto>,
}

/// Answer to `session.attach`. `delta`: the viewer's state is still valid; records
/// after `resume.after_seq` follow as `session.event`, and `pending` is the full
/// pending set. `snapshot`: `session.snapshot` notifications follow.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum SessionAttachResult {
    /// Resume from the viewer's cursor.
    Delta {
        /// The epoch.
        epoch: String,
        /// The full pending set.
        pending: RemotePending,
    },
    /// A snapshot follows.
    Snapshot {
        /// The epoch.
        epoch: String,
    },
}

impl<'de> Deserialize<'de> for SessionAttachResult {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        use serde::de::Error;
        // Keep pending DTOs out of the internally tagged enum's Content buffer:
        // question text uses JSON RawValue, just like snapshot message blocks.
        #[derive(Deserialize)]
        struct Fields {
            mode: String,
            epoch: String,
            #[serde(default)]
            pending: Value,
        }
        let fields = Fields::deserialize(deserializer)?;
        match fields.mode.as_str() {
            "delta" => Ok(Self::Delta {
                epoch: fields.epoch,
                pending: serde_json::from_value(fields.pending).map_err(D::Error::custom)?,
            }),
            "snapshot" => Ok(Self::Snapshot {
                epoch: fields.epoch,
            }),
            mode => Err(D::Error::custom(format!("unknown attach mode: {mode}"))),
        }
    }
}

/// `session.snapshot` (host to viewer): `begin`, then `messages` pages, then
/// `records` pages, then `end`, all in order on the one connection.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "phase", rename_all = "snake_case")]
pub enum SessionSnapshotParams {
    /// Start of a snapshot.
    Begin {
        /// Session id.
        session_id: String,
        /// The epoch.
        epoch: String,
        /// Session mode.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_mode: Option<SessionModeDto>,
        /// Index of the first message sent; above 0 when older history must be paged.
        first_message_index: u64,
    },
    /// The base conversation, a page at a time.
    Messages {
        /// Session id.
        session_id: String,
        /// The page.
        messages: Vec<MessageDto>,
    },
    /// Records after the base, a page at a time.
    Records {
        /// Session id.
        session_id: String,
        /// The page.
        records: Vec<RemoteSeqRecord>,
    },
    /// End of a snapshot.
    End {
        /// Session id.
        session_id: String,
        /// Where the stream stands.
        cursor: RemoteCursor,
        /// The full pending set.
        pending: RemotePending,
        /// Turn state.
        turn: RemoteTurnState,
        /// Absent while the session has no controls yet.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        controls: Option<ConversationControlsDto>,
    },
}

impl<'de> Deserialize<'de> for SessionSnapshotParams {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Self::from_wire(&Value::deserialize(deserializer)?).map_err(serde::de::Error::custom)
    }
}

impl SessionSnapshotParams {
    pub(crate) fn from_wire(object: &Value) -> Result<Self, serde_json::Error> {
        use serde::de::Error;
        if !object.is_object() {
            return Err(serde_json::Error::custom("snapshot is not an object"));
        }
        let phase: String = field(object, "phase")?;
        let session_id = field(object, "session_id")?;
        Ok(match phase.as_str() {
            "begin" => Self::Begin {
                session_id,
                epoch: field(object, "epoch")?,
                session_mode: optional(object, "session_mode")?,
                first_message_index: field(object, "first_message_index")?,
            },
            "messages" => Self::Messages {
                session_id,
                messages: field(object, "messages")?,
            },
            "records" => Self::Records {
                session_id,
                records: required(object, "records")?
                    .as_array()
                    .ok_or_else(|| serde_json::Error::custom("snapshot records must be an array"))?
                    .iter()
                    .map(RemoteSeqRecord::from_wire)
                    .collect::<Result<_, _>>()?,
            },
            "end" => Self::End {
                session_id,
                cursor: field(object, "cursor")?,
                pending: field(object, "pending")?,
                turn: field(object, "turn")?,
                controls: optional(object, "controls")?,
            },
            _ => {
                return Err(serde_json::Error::custom(format!(
                    "unknown snapshot phase: {phase}"
                )))
            }
        })
    }
}

/// `session.event` (host to viewer): the next record of a session the viewer is attached to.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionEventParams {
    /// Session id.
    pub session_id: String,
    /// Position.
    pub seq: u64,
    /// The record.
    pub record: RemoteRecord,
}

impl RemoteSeqRecord {
    fn from_wire(object: &Value) -> Result<Self, serde_json::Error> {
        // Preserve the sequence representation accepted by Serde's struct derive.
        if object.is_array() {
            return Self::deserialize(object);
        }
        Ok(Self {
            seq: field(object, "seq")?,
            record: RemoteRecord::from_wire(required(object, "record")?)?,
        })
    }
}

impl SessionEventParams {
    pub(crate) fn from_wire(object: &Value) -> Result<Self, serde_json::Error> {
        let session_id = field(object, "session_id")?;
        let RemoteSeqRecord { seq, record } = RemoteSeqRecord::from_wire(object)?;
        Ok(Self {
            session_id,
            seq,
            record,
        })
    }
}

/// `session.pending` (host to viewer): the pending set changed (replaces the previous one).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionPendingParams {
    /// Session id.
    pub session_id: String,
    /// The full pending set.
    pub pending: RemotePending,
}

/// `session.reset` (host to viewer): the base changed; a fresh snapshot follows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionResetParams {
    /// Session id.
    pub session_id: String,
}

/// `session.closed` (host to viewer): the session is no longer remote-enabled or was ended.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionClosedParams {
    /// Session id.
    pub session_id: String,
    /// Why.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// `session.detach` (request).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionDetachParams {
    /// Session id.
    pub session_id: String,
}

/// `session.presence` (notification, viewer to host).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionPresenceParams {
    /// Session id.
    pub session_id: String,
    /// Whether this viewer is looking at the session.
    pub foreground: bool,
}

/// `session.history` (request): older messages than the snapshot included.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionHistoryParams {
    /// Session id.
    pub session_id: String,
    /// Index into the base messages; the page ends just before it.
    pub before_index: u64,
    /// Page size.
    pub limit: u32,
}

/// `session.history` result.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionHistoryResult {
    /// The messages.
    pub messages: Vec<MessageDto>,
    /// Index of `messages[0]` in the base conversation.
    pub first_index: u64,
    /// Whether anything older remains.
    pub has_more: bool,
}

/// Semantic result positions strictly after the caller's acknowledged cursor.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionActivityParams {
    /// Session id.
    pub session_id: String,
    /// Last activity cursor the caller has acknowledged; the page starts after it.
    pub after: u64,
}

/// One semantic result position in a session's activity log.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionActivityEntry {
    /// Position in the log; consecutive within a page.
    pub cursor: u64,
    /// Durable transcript UUIDs of the messages that make up this result (1 to 16).
    pub result_uuids: Vec<String>,
    /// What kind of result this position records.
    pub kind: SessionActivityKind,
    /// When the result was recorded, in Unix milliseconds.
    pub at: i64,
}

/// Kind of a session activity entry.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SessionActivityKind {
    /// A finished assistant reply.
    Reply,
    /// A background task's result.
    TaskResult,
    /// A turn or task that ended in failure.
    Failure,
}

/// `session.activity` result: a bounded page of positions after the caller's cursor.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionActivityPage {
    /// Entries in cursor order, at most 50.
    pub items: Vec<SessionActivityEntry>,
    /// Latest cursor the host has recorded for the session.
    pub cursor: u64,
    /// Oldest cursor the host still retains; earlier positions are gone.
    pub baseline_cursor: u64,
    /// Whether positions remain beyond this page.
    pub has_more: bool,
}

impl SessionActivityPage {
    /// Reject a discontinuous or unbounded source response before exposing any
    /// positions to the personal read cursor.
    pub(crate) fn covers_after(&self, after: u64) -> bool {
        let start = after.max(self.baseline_cursor);
        let count = self.cursor.saturating_sub(start).min(50);
        self.baseline_cursor <= self.cursor
            && self.items.len() == count as usize
            && self.has_more == (self.cursor.saturating_sub(start) > count)
            && self.items.iter().enumerate().all(|(index, item)| {
                item.cursor == start + (index as u64) + 1
                    && (1..=16).contains(&item.result_uuids.len())
                    && item.result_uuids.iter().all(|id| {
                        id.len() == 36
                            && id.bytes().enumerate().all(|(offset, byte)| {
                                if matches!(offset, 8 | 13 | 18 | 23) {
                                    byte == b'-'
                                } else {
                                    byte.is_ascii_hexdigit()
                                }
                            })
                    })
            })
    }
}

/// `session.activityPreview` (request): text of the results up to a cursor.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionActivityPreviewParams {
    /// Session id.
    pub session_id: String,
    /// Cursor of the last activity entry to preview.
    pub through: u64,
}

/// `session.activityPreview` result.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionActivityPreview {
    /// Whether the host could still produce the preview; when false, `messages` is empty.
    pub available: bool,
    /// Assistant text messages only, each with its durable transcript UUID.
    pub messages: Vec<MessageDto>,
}

impl SessionActivityPreview {
    /// Accept only bounded user-visible text, with an exact durable UUID on
    /// each row. Never forward tool args/results, attachments or reasoning.
    pub(crate) fn valid(&self) -> bool {
        if !self.available {
            return self.messages.is_empty();
        }
        let mut seen = std::collections::HashSet::new();
        let mut blocks = 0;
        let mut units = 0;
        (1..=16).contains(&self.messages.len())
            && self.messages.iter().all(|message| {
                let Some(id) = message.transcript_uuid.as_deref() else {
                    return false;
                };
                message.role == "assistant"
                    && id.len() == 36
                    && seen.insert(id)
                    && id.bytes().enumerate().all(|(i, b)| {
                        if matches!(i, 8 | 13 | 18 | 23) {
                            b == b'-'
                        } else {
                            b.is_ascii_hexdigit()
                        }
                    })
                    && message.images.is_empty()
                    && message.loop_wakeup.is_none()
                    && message.visualization_context.is_none()
                    && message.skill_name.is_none()
                    && !message.blocks.is_empty()
                    && message.blocks.iter().all(|block| {
                        let client::protocol::message::MessageBlockDto::Text { text } = block
                        else {
                            return false;
                        };
                        blocks += 1;
                        units += text.code_units.len();
                        blocks <= 16 && units <= 32768
                    })
            })
    }
}

/// `image.get` (request).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImageGetParams {
    /// The ref a record carries.
    #[serde(rename = "ref")]
    pub image_ref: String,
    /// The variant the viewer needs. Omitted by legacy clients.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<SessionImageSize>,
    /// Starting offset in base64 characters for an original.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offset: Option<usize>,
}

/// A display thumbnail or an original image.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionImageSize {
    /// A smaller image for the transcript.
    Thumbnail,
    /// The original bytes for viewing and export.
    Original,
}

/// `image.get` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImageGetResult {
    /// MIME type.
    pub media_type: String,
    /// The bytes, base64.
    pub base64: String,
    /// Next base64 offset when returning an original in several frames.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_offset: Option<usize>,
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/// `prompt.send` (request). While a turn runs the host takes plain text only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PromptSendParams {
    /// Session id.
    pub session_id: String,
    /// Prompt text.
    pub text: String,
    /// At most 4, each already shrunk to 2 MiB or less by the viewer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub images: Option<Vec<ImageRefDto>>,
    /// Chosen by the viewer; makes a retry after a reconnect recognizable.
    pub client_request_id: String,
}

/// `prompt.send` result.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct PromptSendResult {
    /// Assigned by the host (a random 53-bit integer).
    pub turn_id: u64,
}

/// `turn.cancel` (request).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TurnCancelParams {
    /// Session id.
    pub session_id: String,
    /// The turn to cancel, if known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<u64>,
}

/// `permission.respond` (request). First answer wins; a late one fails with `not_pending`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermissionRespondParams {
    /// Session id.
    pub session_id: String,
    /// The request answered.
    pub request_id: u64,
    /// The host refuses `allow_always` unless enabled, and never switches to bypass.
    pub decision: PermissionResponseDto,
}

/// `question.answer` (request): `answers` maps question text to the chosen label(s).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuestionAnswerParams {
    /// Session id.
    pub session_id: String,
    /// The question answered.
    pub request_id: u64,
    /// Question text to chosen label(s).
    pub answers: BTreeMap<String, String>,
}

/// `question.cancel` (request).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuestionCancelParams {
    /// Session id.
    pub session_id: String,
    /// The question dismissed.
    pub request_id: u64,
}

/// `controls.set_model` (request).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ControlsSetModelParams {
    /// Session id.
    pub session_id: String,
    /// The model.
    pub model: String,
}

/// `controls.set_reasoning` (request).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ControlsSetReasoningParams {
    /// Session id.
    pub session_id: String,
    /// The selection.
    pub selection: ReasoningSelectionDto,
}

/// Live session permission modes accepted by the engine (their wire ids).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum PermissionModeId {
    /// Ask for everything not allowed.
    #[serde(rename = "default")]
    Default,
    /// Accept edits automatically.
    #[serde(rename = "acceptEdits")]
    AcceptEdits,
    /// Engine-decided automatic mode.
    #[serde(rename = "auto")]
    Auto,
    /// Never ask; deny what is not allowed.
    #[serde(rename = "dontAsk")]
    DontAsk,
    /// Allow everything. The host refuses this from a remote device.
    #[serde(rename = "bypassPermissions")]
    BypassPermissions,
}

/// `controls.set_permission_mode` (request); `bypassPermissions` is refused with `forbidden`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ControlsSetPermissionModeParams {
    /// Session id.
    pub session_id: String,
    /// The mode.
    pub mode: PermissionModeId,
}

/// `models.list` (request).
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct ModelsListParams {
    /// The session whose available models are wanted, if they differ per session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

/// `models.list` result.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModelsListResult {
    /// Model ids.
    pub models: Vec<String>,
    /// The current model.
    pub current: String,
    /// Details, when the host sends them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<Vec<ModelDetailsDto>>,
}

// ---------------------------------------------------------------------------
// Bots
// ---------------------------------------------------------------------------
//
// Only a viewer that declared `REMOTE_FEATURE_BOTS` in `initialize.app.features`
// may call these; any other gets the unknown-method error. A Bot's chats are
// ordinary sessions, reached through `bot.threads.list` and then used with the
// `session.*` and command methods unchanged. They never appear in
// `sessions.list`.

/// Where a Bot stands, derived from its chats.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemoteBotStatus {
    /// No chat is running or waiting.
    Idle,
    /// A chat is running a turn.
    Running,
    /// A chat is waiting for an answer.
    RequiresAction,
}

/// One Bot whose Remote Control switch is on, in `bots.list` / `bots.changed`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteBotSummary {
    /// Bot id.
    pub bot_id: String,
    /// Display name.
    pub name: String,
    /// What the Bot is for.
    pub description: String,
    /// Status.
    pub status: RemoteBotStatus,
    /// Chats waiting for an answer right now. Missing, or anything but a count, reads as none.
    #[serde(default, deserialize_with = "count_or_zero")]
    pub waiting_threads: u32,
    /// Epoch milliseconds of the Bot's latest chat activity.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_activity_at: Option<u64>,
    /// Folders the Bot asked for that nobody has answered. Missing, or anything but a count, reads as none.
    #[serde(
        default,
        deserialize_with = "count_or_zero",
        skip_serializing_if = "is_zero"
    )]
    pub pending_workspace_requests: u32,
}

fn is_zero(count: &u32) -> bool {
    *count == 0
}

/// A count, and zero for anything else: the Bot stays in the list with a bad number.
fn count_or_zero<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<u32, D::Error> {
    let value = Value::deserialize(deserializer)?;
    Ok(value
        .as_u64()
        .and_then(|count| u32::try_from(count).ok())
        .unwrap_or(0))
}

/// `bots.list` / `bots.watch` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotsListResult {
    /// The Bots.
    pub bots: Vec<RemoteBotSummary>,
}

/// `bots.changed` (host to viewer): always the full list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotsChangedParams {
    /// The Bots.
    pub bots: Vec<RemoteBotSummary>,
}

/// `bot.threads.list` (request): the Bot's chats, newest first, at most 50.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotThreadsListParams {
    /// Bot id.
    pub bot_id: String,
}

/// `bot.threads.list` result. `project_label` is the Bot's name and `bot_id` is
/// set on every entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotThreadsListResult {
    /// The chats.
    pub sessions: Vec<RemoteSessionSummary>,
}

/// `bot.thread.create` (request): start a new chat of the Bot. A retry with the
/// same `client_request_id` returns the same chat.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotThreadCreateParams {
    /// Bot id.
    pub bot_id: String,
    /// Chosen by the viewer; makes a retry after a reconnect recognizable.
    pub client_request_id: String,
    /// The folder the chat works in: a `workspace_id` of `bot.workspaces.list`.
    /// Absent, the chat works in the Bot's own folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
}

/// `bot.thread.create` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotThreadCreateResult {
    /// The new chat's session id.
    pub session_id: String,
}

// ---------------------------------------------------------------------------
// The folders a Bot works in
// ---------------------------------------------------------------------------
//
// Besides its own folder a Bot works in folders of the owner's. A viewer sees
// them, changes how far the Bot may go in one, takes one away, answers the
// requests the Bot made for more, and starts a chat in one. A viewer can give a
// Bot only a folder that is among the desktop's projects: it never names a path
// of its own. Every method answers with the folders as they are after it.

/// How far a Bot may go in a folder.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemoteBotWorkspaceMode {
    /// The Bot may read what the folder holds.
    Read,
    /// The Bot may read and change it.
    Write,
}

/// A folder of the owner's that a Bot works in, besides its own.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteBotWorkspace {
    /// Names the folder for as long as the Bot has it, and the same whenever it
    /// is given again: for `bot.thread.create`, `set_mode` and `remove`.
    pub workspace_id: String,
    /// What the owner calls the folder; the folder's name if they did not name it.
    pub label: String,
    /// Where the folder is, on the desktop.
    pub path: String,
    /// How far the Bot may go in it.
    pub mode: RemoteBotWorkspaceMode,
}

/// A project of the desktop that the Bot does not have yet.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteBotProject {
    /// Where the project is; what `bot.workspace.add` takes.
    pub path: String,
    /// The project's name.
    pub label: String,
}

/// A folder the Bot asked for while it worked, and nobody has answered.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteBotWorkspaceRequest {
    /// Names the request, for `bot.workspace.request.decide`.
    pub request_id: String,
    /// The folder.
    pub path: String,
    /// How far the Bot asked to go in it.
    pub mode: RemoteBotWorkspaceMode,
    /// What the Bot said it wants the folder for. One line.
    pub reason: String,
    /// Epoch milliseconds.
    pub created_at: u64,
}

/// `bot.workspaces.list` (request).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotWorkspacesListParams {
    /// Bot id.
    pub bot_id: String,
}

/// The answer to `bot.workspaces.list` and to each method below: the Bot's
/// folders as they are now.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct BotWorkspacesResult {
    /// The folders the owner gave the Bot, besides its own.
    pub workspaces: Vec<RemoteBotWorkspace>,
    /// The desktop's projects that the Bot does not have: what may be added.
    pub projects: Vec<RemoteBotProject>,
    /// What the Bot asked for and nobody answered, oldest first.
    pub requests: Vec<RemoteBotWorkspaceRequest>,
}

/// A Bot's scheduled task with an editable folder. No paths, prompts or session data.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteBotRoutine {
    /// Stable task id within the Bot.
    pub routine_id: String,
    /// User-supplied name, or an empty string for an unnamed task.
    pub name: String,
    /// Schedule in the desktop's time zone.
    pub cron: String,
    /// None denotes the Bot's own folder. An absent grant may be replaced.
    pub workspace_id: Option<String>,
}

/// `bot.routine.set_workspace`. Both workspace ids are opaque, never paths.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotRoutineSetWorkspaceParams {
    /// Remote-enabled Bot.
    pub bot_id: String,
    /// The task to change.
    pub routine_id: String,
    /// Reject changes based on an obsolete folder assignment.
    pub expected_workspace_id: Option<String>,
    /// The chosen grant, or null for the Bot's own folder.
    pub workspace_id: Option<String>,
}

/// `bot.workspace.add` (request): give the Bot one of the desktop's projects.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotWorkspaceAddParams {
    /// Bot id.
    pub bot_id: String,
    /// The `path` of one of the `projects` of `bot.workspaces.list`.
    pub path: String,
    /// How far the Bot may go in it.
    pub mode: RemoteBotWorkspaceMode,
}

/// `bot.workspace.set_mode` (request).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotWorkspaceSetModeParams {
    /// Bot id.
    pub bot_id: String,
    /// The folder.
    pub workspace_id: String,
    /// How far the Bot may go in it from now on.
    pub mode: RemoteBotWorkspaceMode,
}

/// `bot.workspace.remove` (request): take the folder away from the Bot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotWorkspaceRemoveParams {
    /// Bot id.
    pub bot_id: String,
    /// The folder.
    pub workspace_id: String,
}

/// The answer to a folder a Bot asked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemoteBotWorkspaceDecision {
    /// Give the Bot the folder, with the access it asked for.
    Approve,
    /// Give it nothing.
    Deny,
}

/// `bot.workspace.request.decide` (request).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotWorkspaceRequestDecideParams {
    /// Bot id.
    pub bot_id: String,
    /// The request.
    pub request_id: String,
    /// The answer.
    pub decision: RemoteBotWorkspaceDecision,
}

#[cfg(test)]
mod activity_page_tests {
    use super::*;

    #[test]
    fn borrowed_notification_and_snapshot_share_record_validation() {
        use serde_json::json;
        for event in [
            json!({"type":"text_delta","text":"x".repeat(65536)}),
            json!({"type":"message_complete","message":{"role":"assistant","blocks":[{"type":"text","text":"你好"}]}}),
            json!({"type":"future","extra":{"unknown":[1,2,3]}}),
            json!({"type":"turn_started","turn_id":"not a number"}),
        ] {
            let params = json!({"session_id":"s","seq":1,"record":{"type":"event","event":event,"truncated":true}});
            let decoded = SessionEventParams::from_wire(&params).unwrap();
            let RemoteRecord::Event {
                event: decoded_event,
                truncated,
            } = &decoded.record
            else {
                panic!()
            };
            assert!(*truncated);
            assert_eq!(
                decoded_event.known().is_some(),
                matches!(
                    event["type"].as_str(),
                    Some("message_complete" | "text_delta")
                )
            );
            if decoded_event.known().is_none() {
                assert_eq!(serde_json::to_value(decoded_event).unwrap(), event);
            }
            let snapshot = json!({"phase":"records","session_id":"s","records":[params]});
            let SessionSnapshotParams::Records { records, .. } =
                SessionSnapshotParams::from_wire(&snapshot).unwrap()
            else {
                panic!()
            };
            assert_eq!(records[0].record, decoded.record);
        }
        for bad in [
            json!({"session_id":3,"seq":1,"record":{"type":"event","event":3}}),
            json!({"session_id":"s","seq":-1,"record":{"type":"future"}}),
            json!({"session_id":"s","seq":1,"record":{"type":"event"}}),
            json!({"session_id":"s","seq":1,"record":{"type":"event","event":{},"truncated":"yes"}}),
        ] {
            assert!(SessionEventParams::from_wire(&bad).is_err());
        }
    }

    #[test]
    fn preview_accepts_exact_text_and_rejects_other_payloads() {
        let valid = serde_json::json!({"available":true,"messages":[{"role":"assistant","transcript_uuid":"3b8d33b8-4f4c-4659-b676-390a52c8daed","blocks":[{"type":"text","text":"answer"}]}]});
        let is_valid = |value| {
            serde_json::from_value::<SessionActivityPreview>(value)
                .unwrap()
                .valid()
        };
        assert!(is_valid(valid.clone()));
        let mut bad = valid.clone();
        bad["messages"][0]["blocks"][0] =
            serde_json::json!({"type":"thinking","thinking":"private"});
        assert!(!is_valid(bad));
        let mut oversized = valid;
        oversized["messages"][0]["blocks"][0]["text"] = serde_json::json!("x".repeat(32769));
        assert!(!is_valid(oversized));
    }

    #[test]
    fn activity_pages_follow_semantic_ordinals_and_reject_gaps_and_oversized_ids() {
        let mut page: SessionActivityPage = serde_json::from_value(serde_json::json!({
            "cursor": 4, "baselineCursor": 3, "hasMore": false,
            "items": [{"cursor":4, "at":17,"kind":"taskResult","resultUuids":["3b8d33b8-4f4c-4659-b676-390a52c8daed"]}]
        })).unwrap();
        assert!(page.covers_after(0));
        page.items[0].cursor = 3;
        assert!(!page.covers_after(0));
        page.items[0].cursor = 4;
        page.items[0]
            .result_uuids
            .resize(17, "3b8d33b8-4f4c-4659-b676-390a52c8daed".into());
        assert!(!page.covers_after(0));
        page.items.clear();
        assert!(page.covers_after(u64::MAX));
        page.has_more = true;
        assert!(!page.covers_after(4));
    }
}
