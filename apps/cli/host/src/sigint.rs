//! Bridge `tokio::signal::ctrl_c` → REPL state machine.
//!
//! The REPL needs to react to Ctrl+C in two modes:
//!   - Turn in flight: cancel the turn via `CancellationToken`
//!   - Idle prompt: arm a flag, exit on second Ctrl+C within 2 seconds
//!
//! See plan `docs/superpowers/plans/2026-05-25-m5-13-repl-mode.md` Task 3.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

/// SIGINT source that bridges `tokio::signal::ctrl_c` to the REPL state
/// machine.
pub struct SigintSource {
    /// Fires once per Ctrl+C received.
    notify: Arc<Notify>,
    idle_since: Mutex<Option<Instant>>,
    listener: Option<tokio::task::JoinHandle<()>>,
}

impl Drop for SigintSource {
    fn drop(&mut self) {
        if let Some(listener) = self.listener.take() {
            listener.abort();
        }
    }
}

impl SigintSource {
    /// Spawn the background SIGINT listener task. Returns a handle that REPL
    /// components can subscribe to.
    #[must_use]
    pub fn spawn() -> Self {
        let notify = Arc::new(Notify::new());
        // Register before displaying the idle prompt. There is one active
        // consumer, either the idle reader or a turn. Keep a pending signal
        // across the short handoff between them.
        #[cfg(unix)]
        let stream = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt());
        #[cfg(windows)]
        let stream = tokio::signal::windows::ctrl_c();
        let listener = match stream {
            Ok(mut stream) => {
                let events = notify.clone();
                Some(tokio::spawn(async move {
                    while stream.recv().await.is_some() {
                        events.notify_one();
                    }
                }))
            }
            Err(error) => {
                tracing::warn!(%error, "could not listen for Ctrl+C");
                None
            }
        };
        Self {
            notify,
            idle_since: Mutex::new(None),
            listener,
        }
    }

    /// Await the next Ctrl+C signal.
    pub async fn wait(&self) {
        self.notify.notified().await;
    }

    /// Spawn a background task that calls `token.cancel()` on the next
    /// Ctrl+C, then exits. Abort the returned handle at the end of the turn.
    #[must_use]
    pub fn arm_for_turn(&self, token: CancellationToken) -> tokio::task::JoinHandle<()> {
        let notify = self.notify.clone();
        tokio::spawn(async move {
            notify.notified().await;
            token.cancel();
        })
    }

    /// Test the deadline when the signal arrives. A timer from an earlier
    /// prompt cannot disarm a newly armed prompt.
    #[must_use]
    pub fn take_idle_armed(&self) -> bool {
        self.idle_since
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
            .is_some_and(|at| at.elapsed() < Duration::from_secs(2))
    }

    /// Begin the idle double-interrupt window.
    pub fn arm_idle(&self) {
        *self
            .idle_since
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(Instant::now());
    }

    /// Forget a prior idle interrupt when input starts.
    pub fn disarm_idle(&self) {
        *self
            .idle_since
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn idle_armed_round_trip() {
        let s = SigintSource {
            notify: Arc::new(Notify::new()),
            idle_since: Mutex::new(None),
            listener: None,
        };
        assert!(!s.take_idle_armed());
        s.arm_idle();
        assert!(s.take_idle_armed());
        assert!(!s.take_idle_armed());
        *s.idle_since.lock().unwrap() = Some(Instant::now() - Duration::from_secs(3));
        assert!(!s.take_idle_armed());
        s.arm_idle();
        s.disarm_idle();
        assert!(!s.take_idle_armed());
    }

    #[tokio::test]
    async fn arm_for_turn_cancels_token_on_notify() {
        let s = SigintSource {
            notify: Arc::new(Notify::new()),
            idle_since: Mutex::new(None),
            listener: None,
        };
        let token = CancellationToken::new();
        let _h = s.arm_for_turn(token.clone());
        // Deliver before the spawned task gets its first poll.
        s.notify.notify_one();
        tokio::time::timeout(Duration::from_secs(2), token.cancelled())
            .await
            .expect("an interrupt between consumers must be retained");
    }
}
