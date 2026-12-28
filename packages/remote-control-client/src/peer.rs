//! The WebRTC seam. The real implementation (over `lingxi-webrtc-core`'s `RtcSession`
//! in data-only mode) is wired in by the app layer; this crate only needs what is
//! described here, and tests use the in-memory fake in [`crate::testing`].
//!
//! The mapping onto `lingxi_webrtc_core::RtcSession` is one to one:
//!
//! | here                              | `lingxi-webrtc-core`                                                        |
//! |-----------------------------------|-----------------------------------------------------------------------------|
//! | [`PeerConnector::create_offerer`] | `RtcSession::with_config(SessionConfig::data_only(IceConfig{servers, relay_only: false}))`, `gather_timeout = Some(config.gather_timeout)` |
//! | [`PeerHandle::offer_sdp`]         | `offer()` (bounded gathering, complete SDP)                                 |
//! | [`PeerHandle::apply_answer`]      | `apply_answer(sdp)`; `AnswerOutcome::{Ready, TimedOut}` is [`PeerAnswer`]   |
//! | [`PeerHandle::send`]              | `send_bytes(&[u8])` (at most 16 KiB; awaits buffer space)                   |
//! | [`PeerEvent::Message`]            | `receive()` (a pump task owns the `&mut` session part)                      |
//! | [`PeerEvent::Open`]               | `subscribe_ready()` turning `true`                                          |
//! | [`PeerEvent::State`]              | `subscribe_connection_state()`                                              |
//! | [`PeerEvent::Closed`]             | `receive()` returning `None` (`receive_overflowed()` says `receive_overflow`), `close()` |
//! | [`PeerHandle::close`]             | `close()` (async there: the adapter spawns it)                              |
//!
//! `apply_answer` of the real session waits for the channel to open (at most 15 s),
//! so it is awaited together with the [`PeerEvent::Open`] event and bounded by the
//! same 15 s.

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use bytes::Bytes;
use tokio::sync::{mpsc, OwnedSemaphorePermit, Semaphore};

use crate::version::{DATA_CHANNEL_BUFFER_HIGH_BYTES, FRAGMENT_MAX_BYTES, MESSAGE_MAX_BYTES};

/// What a viewer asks of a new peer connection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PeerConfig {
    /// ICE servers (STUN `urls`, no TURN in v1).
    pub stun_urls: Vec<String>,
    /// Label of the reliable, ordered DataChannel to create (`lingxi-agent`).
    pub channel_label: String,
    /// Longest wait for ICE candidates before offering with what has arrived.
    pub gather_timeout: Duration,
}

/// State of the underlying connection, as WebRTC reports it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PeerConnectionState {
    /// Created.
    New,
    /// Negotiating.
    Connecting,
    /// Connected.
    Connected,
    /// Temporarily lost; may recover.
    Disconnected,
    /// ICE gave up.
    Failed,
    /// Closed.
    Closed,
}

/// What a peer reports, in order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PeerEvent {
    /// The DataChannel is open.
    Open,
    /// One binary DataChannel message (one fragment). Adapters must not pass text
    /// messages through: they end the peer with `Closed("protocol_error")`.
    Message(Bytes),
    /// The connection state changed.
    State(PeerConnectionState),
    /// The DataChannel or connection ended, whoever ended it. Always the last event.
    Closed(String),
}

// Allow one maximum-size snapshot plus a normal send window. Tiny messages
// also pay a minimum charge so queue nodes cannot grow without limit.
const RECEIVE_BYTES: usize = MESSAGE_MAX_BYTES + DATA_CHANNEL_BUFFER_HIGH_BYTES;
const MIN_CHARGE: usize = 1024;
const EVENT_SLOTS: usize = 2048;

struct Incoming {
    data: Bytes,
    _permit: OwnedSemaphorePermit,
    _slot: OwnedSemaphorePermit,
}

impl AsRef<[u8]> for Incoming {
    fn as_ref(&self) -> &[u8] {
        &self.data
    }
}

/// Both transports retain the charge while a fragment is waiting for
/// ordering, crossing a channel, or held by the RPC reader.
pub(crate) struct ReceiveBudget {
    bytes: Arc<Semaphore>,
    slots: Arc<Semaphore>,
}

impl Default for ReceiveBudget {
    fn default() -> Self {
        Self {
            bytes: Arc::new(Semaphore::new(RECEIVE_BYTES)),
            slots: Arc::new(Semaphore::new(EVENT_SLOTS)),
        }
    }
}

impl ReceiveBudget {
    pub(crate) fn charge(&self, data: Bytes, capacity: usize) -> Option<Bytes> {
        let charge = u32::try_from(capacity.max(data.len()).max(MIN_CHARGE)).ok()?;
        let slot = self.slots.clone().try_acquire_owned().ok()?;
        let permit = self.bytes.clone().try_acquire_many_owned(charge).ok()?;
        Some(Bytes::from_owner(Incoming {
            data,
            _permit: permit,
            _slot: slot,
        }))
    }
}

/// Single producer for a direct peer. A send error ends the stream, including
/// an explicit close reason when a slow consumer exhausts either limit.
pub struct PeerEventSender {
    events: mpsc::Sender<PeerEvent>,
    budget: ReceiveBudget,
    ended: bool,
}

/// Ordered, budgeted events. Only the sender below can populate this stream.
pub struct PeerEvents(mpsc::Receiver<PeerEvent>);

impl PeerEvents {
    /// The final slot is exclusively for Closed, even during overload.
    pub fn channel() -> (PeerEventSender, Self) {
        let (events, receiver) = mpsc::channel(EVENT_SLOTS + 1);
        let sender = PeerEventSender {
            events,
            budget: ReceiveBudget::default(),
            ended: false,
        };
        (sender, Self(receiver))
    }

    /// Read the next event in transport order.
    pub async fn recv(&mut self) -> Option<PeerEvent> {
        self.0.recv().await
    }
}

impl PeerEventSender {
    /// Wait for the consumer to drop its receiver.
    pub async fn closed(&self) {
        self.events.closed().await;
    }

    /// Charge the actual WebRTC receive buffer, including spare capacity.
    pub fn send_binary(&mut self, data: bytes::BytesMut) -> Result<(), &'static str> {
        let capacity = data.capacity();
        self.enqueue(PeerEvent::Message(data.freeze()), capacity)
    }

    /// Queue an event. Use `send_binary` for a transport-owned mutable buffer.
    pub fn send(&mut self, event: PeerEvent) -> Result<(), &'static str> {
        self.enqueue(event, 0)
    }

    // Transfer the same charged buffer through both queues. RPC releases
    // its charge by dropping the fragment.
    fn enqueue(&mut self, event: PeerEvent, capacity: usize) -> Result<(), &'static str> {
        if self.ended || self.events.is_closed() {
            return Err("closed");
        }
        let event = match event {
            PeerEvent::Closed(_) => {
                self.ended = true;
                event
            }
            _ if self.events.capacity() <= 1 => return self.fail("receive_overflow"),
            PeerEvent::Message(data) => {
                if data.len() > FRAGMENT_MAX_BYTES {
                    return self.fail("protocol_error");
                }
                let Some(data) = self.budget.charge(data, capacity) else {
                    return self.fail("receive_overflow");
                };
                PeerEvent::Message(data)
            }
            other => other,
        };
        self.events.try_send(event).map_err(|_| "closed")
    }

    fn fail(&mut self, reason: &'static str) -> Result<(), &'static str> {
        self.ended = true;
        let _ = self.events.try_send(PeerEvent::Closed(reason.into()));
        Err(reason)
    }
}

/// How applying the answer ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PeerAnswer {
    /// The DataChannel is open.
    Ready,
    /// The channel did not open in time.
    TimedOut,
}

/// A WebRTC failure.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct PeerError(pub String);

/// Creates data-only offerer peer connections.
#[async_trait]
pub trait PeerConnector: Send + Sync {
    /// Build a data-only peer connection (no audio or video) with the given STUN
    /// servers, as the offerer, with the DataChannel created and events flowing.
    async fn create_offerer(&self, config: PeerConfig) -> Result<PeerOfferer, PeerError>;
}

/// A new offerer and its event stream.
pub struct PeerOfferer {
    /// The control surface.
    pub peer: Arc<dyn PeerHandle>,
    /// Events, starting with whatever happens during negotiation.
    pub events: PeerEvents,
}

impl std::fmt::Debug for PeerOfferer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PeerOfferer").finish_non_exhaustive()
    }
}

/// One peer connection.
#[async_trait]
pub trait PeerHandle: Send + Sync {
    /// Take the independent bulk channel once. Older/fake peers may omit it.
    fn take_file_channel(&self) -> Option<crate::files::FilePeer> {
        None
    }

    /// Create the offer, set it locally and wait (at most the configured gather
    /// timeout) for ICE gathering; returns the complete SDP with its candidates.
    async fn offer_sdp(&self) -> Result<String, PeerError>;

    /// Apply the host's answer SDP and wait (at most 15 s) for the DataChannel to
    /// open, like `RtcSession::apply_answer`. An adapter whose session returns
    /// earlier may return [`PeerAnswer::Ready`] at once; [`PeerEvent::Open`] is what
    /// the connection finally waits for.
    async fn apply_answer(&self, sdp: &str) -> Result<PeerAnswer, PeerError>;

    /// Send one binary message (one fragment), waiting while the send buffer holds
    /// more than about 1 MiB.
    async fn send(&self, data: Vec<u8>) -> Result<(), PeerError>;

    /// Close the channel and the connection. Idempotent.
    fn close(&self);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::direct::DirectLink;
    use crate::testing::FakePeerNetwork;
    use crate::transport::{FragmentLink, LinkEvent};

    #[tokio::test]
    async fn transport_spare_capacity_is_charged_until_the_last_reference_drops() {
        let (mut sender, mut events) = PeerEvents::channel();
        let mut packet = bytes::BytesMut::with_capacity(FRAGMENT_MAX_BYTES);
        packet.extend_from_slice(b"short");
        let capacity = packet.capacity();
        let original = packet.as_ptr();
        sender.send_binary(packet).unwrap();
        let Some(PeerEvent::Message(data)) = events.recv().await else {
            panic!()
        };
        assert_eq!(data.as_ptr(), original);
        let copy = data.clone();
        drop(data);
        assert_eq!(
            sender.budget.bytes.available_permits(),
            RECEIVE_BYTES - capacity
        );
        drop(copy);
        assert_eq!(sender.budget.bytes.available_permits(), RECEIVE_BYTES);
    }

    #[tokio::test]
    async fn slow_rpc_keeps_one_budget_across_both_queues_and_closes_in_order() {
        let peer = FakePeerNetwork::new()
            .create_offerer(PeerConfig {
                stun_urls: vec![],
                channel_label: "lingxi-agent".into(),
                gather_timeout: Duration::from_secs(1),
            })
            .await
            .unwrap();
        let (mut sender, events) = PeerEvents::channel();
        sender.budget.bytes = Arc::new(Semaphore::new(2 * FRAGMENT_MAX_BYTES));
        let (link, mut rpc) = DirectLink::start(peer.peer, events);
        let message = |id| PeerEvent::Message(Bytes::from(vec![id; FRAGMENT_MAX_BYTES]));
        sender.send(message(1)).unwrap();
        sender.send(PeerEvent::Open).unwrap();
        // Seeing Open guarantees the first fragment is in the second queue.
        link.wait_open().await.unwrap();
        sender.send(message(2)).unwrap();
        assert_eq!(sender.budget.bytes.available_permits(), 0);
        let Some(LinkEvent::Fragment(first)) = rpc.recv().await else {
            panic!()
        };
        assert_eq!(first[0], 1);
        assert_eq!(sender.budget.bytes.available_permits(), 0);
        drop(first);
        sender.send(message(3)).unwrap();
        assert_eq!(sender.send(message(4)), Err("receive_overflow"));
        assert_eq!(sender.send(message(5)), Err("closed"));
        for id in [2, 3] {
            let Some(LinkEvent::Fragment(data)) = rpc.recv().await else {
                panic!()
            };
            assert_eq!(data[0], id);
        }
        assert_eq!(
            rpc.recv().await,
            Some(LinkEvent::Closed("receive_overflow".into()))
        );
        link.close("closed");
        assert_eq!(rpc.recv().await, None);
        assert_eq!(
            sender.budget.bytes.available_permits(),
            2 * FRAGMENT_MAX_BYTES
        );
    }

    #[tokio::test]
    async fn full_event_queue_reserves_terminal_slot_and_new_peer_has_fresh_budget() {
        let (mut sender, mut events) = PeerEvents::channel();
        for _ in 0..EVENT_SLOTS {
            sender.send(PeerEvent::Message(Bytes::new())).unwrap();
        }
        assert_eq!(
            sender.budget.bytes.available_permits(),
            RECEIVE_BYTES - EVENT_SLOTS * MIN_CHARGE
        );
        assert_eq!(sender.send(PeerEvent::Open), Err("receive_overflow"));
        for _ in 0..EVENT_SLOTS {
            assert!(matches!(events.recv().await, Some(PeerEvent::Message(_))));
        }
        assert_eq!(
            events.recv().await,
            Some(PeerEvent::Closed("receive_overflow".into()))
        );
        assert_eq!(sender.budget.bytes.available_permits(), RECEIVE_BYTES);
        let (mut replacement, mut events) = PeerEvents::channel();
        replacement.send(PeerEvent::Open).unwrap();
        assert_eq!(events.recv().await, Some(PeerEvent::Open));
        drop(events);
        assert_eq!(replacement.send(PeerEvent::Open), Err("closed"));
    }
}
