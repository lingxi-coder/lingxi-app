//! A WebRTC DataChannel as a [`FragmentLink`], over a [`PeerHandle`].

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use tokio::sync::{mpsc, watch};

use crate::peer::{PeerConnectionState, PeerEvent, PeerEvents, PeerHandle};
use crate::transport::{FragmentLink, LinkClosed, LinkEvent};
use crate::version::FRAGMENT_MAX_BYTES;

/// How the DataChannel stands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum DirectState {
    /// Negotiating.
    Pending,
    /// Open.
    Open,
    /// Ended, with the reason.
    Closed(String),
}

/// One fragment per binary message. Sending waits inside the peer while its
/// buffer is full, so a large snapshot cannot pile up in memory.
pub(crate) struct DirectLink {
    peer: Arc<dyn PeerHandle>,
    // Each fragment keeps its PeerEvents byte permit until RPC consumes it.
    // The terminal event needs no permit. Serialize it with the last fragment.
    events: Mutex<Option<mpsc::UnboundedSender<LinkEvent>>>,
    state: watch::Sender<DirectState>,
}

impl DirectLink {
    /// Start pumping a peer's events. Returns the link and its inbound events.
    pub(crate) fn start(
        peer: Arc<dyn PeerHandle>,
        mut peer_events: PeerEvents,
    ) -> (Arc<Self>, mpsc::UnboundedReceiver<LinkEvent>) {
        let (events, receiver) = mpsc::unbounded_channel();
        let (state, _) = watch::channel(DirectState::Pending);
        let link = Arc::new(Self {
            peer,
            events: Mutex::new(Some(events)),
            state,
        });
        let pump = Arc::clone(&link);
        tokio::spawn(async move {
            while let Some(event) = peer_events.recv().await {
                match event {
                    PeerEvent::Open => {
                        pump.state.send_if_modified(|state| {
                            if *state == DirectState::Pending {
                                *state = DirectState::Open;
                                true
                            } else {
                                false
                            }
                        });
                    }
                    PeerEvent::Message(data) => {
                        let sent = {
                            let events = pump.events.lock().expect("direct events");
                            let Some(sender) = events.as_ref() else {
                                return;
                            };
                            sender.send(LinkEvent::Fragment(data)).is_ok()
                        };
                        if !sent {
                            pump.close("closed");
                            return;
                        }
                    }
                    // ICE gave up. (`Disconnected` can still recover, and the keepalive
                    // judges a link that stays silent.)
                    PeerEvent::State(PeerConnectionState::Failed) => {
                        pump.close("ice_failed");
                        return;
                    }
                    PeerEvent::State(_) => {}
                    PeerEvent::Closed(reason) => {
                        pump.ended(&reason);
                        return;
                    }
                }
            }
            pump.ended("channel_closed");
        });
        (link, receiver)
    }

    /// Wait until the channel opens (`Ok`) or ends (`Err(reason)`).
    pub(crate) async fn wait_open(&self) -> Result<(), String> {
        let mut receiver = self.state.subscribe();
        loop {
            match receiver.borrow_and_update().clone() {
                DirectState::Open => return Ok(()),
                DirectState::Closed(reason) => return Err(reason),
                DirectState::Pending => {}
            }
            if receiver.changed().await.is_err() {
                return Err("channel_closed".into());
            }
        }
    }

    fn ended(&self, reason: &str) -> bool {
        let Some(events) = self.events.lock().expect("direct events").take() else {
            return false;
        };
        let _ = events.send(LinkEvent::Closed(reason.to_owned()));
        self.state
            .send_replace(DirectState::Closed(reason.to_owned()));
        true
    }
}

#[async_trait]
impl FragmentLink for DirectLink {
    fn max_fragment_bytes(&self) -> usize {
        FRAGMENT_MAX_BYTES
    }

    async fn send_fragment(&self, fragment: Vec<u8>) -> Result<(), LinkClosed> {
        if self.events.lock().expect("direct events").is_none() {
            return Err(LinkClosed("closed".into()));
        }
        self.peer.send(fragment).await.map_err(|e| LinkClosed(e.0))
    }

    fn close(&self, reason: &str) {
        if self.ended(reason) {
            self.peer.close();
        }
    }
}
