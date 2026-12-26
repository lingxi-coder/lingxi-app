//! One FIFO for host controls and streamed output. Only synchronous host
//! controls (which may originate on the consuming UI thread) bypass admission.
//! Permits travel through the optional status observer up to UI consumption.
use super::TurnEvent;
use std::{
    future::Future,
    mem::{size_of, size_of_val},
    sync::Arc,
};
use tokio::sync::{mpsc, OwnedSemaphorePermit, Semaphore};

const MAX_EVENTS: usize = 512;
const MAX_BYTES: usize = 16 * 1024 * 1024;
const MAX_MERGED_TEXT: usize = 64 * 1024;

#[derive(Debug)]
struct Queued {
    event: TurnEvent,
    _budget: Option<(OwnedSemaphorePermit, OwnedSemaphorePermit)>,
}

#[derive(Clone, Debug)]
pub struct TurnSender {
    tx: mpsc::UnboundedSender<Queued>,
    entries: Arc<Semaphore>,
    bytes: Arc<Semaphore>,
}

pub struct TurnReceiver {
    rx: mpsc::UnboundedReceiver<Queued>,
    pending: Option<Queued>,
}

pub fn turn_channel() -> (TurnSender, TurnReceiver) {
    let (tx, rx) = mpsc::unbounded_channel();
    (
        TurnSender {
            tx,
            entries: Arc::new(Semaphore::new(MAX_EVENTS)),
            bytes: Arc::new(Semaphore::new(MAX_BYTES)),
        },
        TurnReceiver { rx, pending: None },
    )
}

fn json_bytes(root: &serde_json::Value) -> usize {
    use serde_json::Value;
    let mut size = 0usize;
    // Walk iteratively for deeply nested tool outputs.
    let mut stack = vec![root];
    while let Some(value) = stack.pop() {
        match value {
            Value::String(text) => size = size.saturating_add(text.capacity()),
            Value::Array(items) => {
                size = size.saturating_add(items.capacity() * size_of::<Value>());
                if size >= MAX_BYTES {
                    return MAX_BYTES;
                }
                stack.extend(items);
            }
            Value::Object(items) => {
                for (key, item) in items {
                    size = size.saturating_add(size_of::<(String, Value)>() + key.capacity());
                    if size >= MAX_BYTES {
                        return MAX_BYTES;
                    }
                    stack.push(item);
                }
            }
            _ => {}
        }
        if size >= MAX_BYTES {
            return MAX_BYTES;
        }
    }
    size
}

fn payload_bytes(event: &TurnEvent) -> usize {
    use TurnEvent::*;
    let size = match event {
        TextDelta(text)
        | ThinkingDelta(text)
        | TerminalSequence { seq: text }
        | ApiRetry { message: text, .. }
        | HookProgressStarted { text, .. }
        | RefusalContinuation {
            salvage_text: text, ..
        } => text.capacity(),
        TextDeltaUtf16(text) => text.capacity() * 2,
        ToolUseStart { input, .. }
        | ToolUseResult { result: input, .. }
        | PermissionRequest { input, .. } => json_bytes(input),
        SystemNotice { body: text, .. }
        | UiLog { text, .. }
        | UiNotify { text, .. }
        | UiToast { text, .. }
        | UiStatus {
            text: Some(text), ..
        }
        | SubagentActivity { text }
        | CompactionCompleted { summary: text, .. } => text.code_units.len() * 2,
        BashOutput { stdout, stderr } => stdout.capacity() + stderr.capacity(),
        AgentStatusSnapshot { agents } => agents
            .iter()
            .map(|agent| {
                size_of_val(agent)
                    + agent.description.capacity()
                    + agent.custom_content.as_ref().map_or(0, String::capacity)
            })
            .sum(),
        MultiAgent(crate::multiagent::MultiAgentEvent::TasksRefreshed(rows)) => rows
            .iter()
            .map(|row| {
                size_of_val(row)
                    + 2 * row.description.code_units.capacity()
                    + row
                        .command
                        .as_ref()
                        .map_or(0, |text| 2 * text.code_units.capacity())
            })
            .sum(),
        MultiAgent(crate::multiagent::MultiAgentEvent::WorkflowUpsert(row)) => {
            row.description.capacity()
                + row.script.as_ref().map_or(0, String::capacity)
                + row.args.as_ref().map_or(0, String::capacity)
        }
        _ => 0,
    };
    // Atomic events larger than the limit are delivered alone, never truncated.
    size.saturating_add(size_of::<Queued>()).min(MAX_BYTES)
}

impl TurnSender {
    /// Synchronous host actions must never wait on the consumer while the
    /// renderer or a session lock is held. Stream producers use send_output.
    pub fn send(&self, event: TurnEvent) -> Result<(), mpsc::error::SendError<TurnEvent>> {
        self.tx
            .send(Queued {
                event,
                _budget: None,
            })
            .map_err(|e| mpsc::error::SendError(e.0.event))
    }

    pub async fn send_output(
        &self,
        event: TurnEvent,
    ) -> Result<(), mpsc::error::SendError<TurnEvent>> {
        self.prepare_output(event).await?()
    }

    /// Reserve space before taking a session lock. The caller can discard
    /// the prepared output if its generation changed during admission.
    pub async fn prepare_output(
        &self,
        event: TurnEvent,
    ) -> Result<
        impl FnOnce() -> Result<(), mpsc::error::SendError<TurnEvent>> + '_,
        mpsc::error::SendError<TurnEvent>,
    > {
        let bytes = payload_bytes(&event) as u32;
        let budget = tokio::select! {
            _ = self.tx.closed() => return Err(mpsc::error::SendError(event)),
            budget = async {
                let slot = self.entries.clone().acquire_owned().await.expect("private semaphore");
                let memory = self.bytes.clone().acquire_many_owned(bytes).await.expect("private semaphore");
                (slot, memory)
            } => budget
        };
        Ok(move || {
            self.tx
                .send(Queued {
                    event,
                    _budget: Some(budget),
                })
                .map_err(|e| mpsc::error::SendError(e.0.event))
        })
    }
}

impl TurnReceiver {
    /// Mirror lifecycle transitions without admitting the event again.
    /// Dropping the UI cancels even a blocked observer.
    pub fn forward<F, Fut>(mut self, mut observe: F) -> Self
    where
        F: FnMut(&TurnEvent) -> Option<Fut> + Send + 'static,
        Fut: Future<Output = ()> + Send + 'static,
    {
        let (tx, rx) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            tokio::select! {
                _ = tx.closed() => {}
                _ = async {
                    while let Some(item) = self.next().await {
                        if let Some(update) = observe(&item.event) { update.await; }
                        if tx.send(item).is_err() { break; }
                    }
                } => {}
            }
        });
        Self { rx, pending: None }
    }

    async fn next(&mut self) -> Option<Queued> {
        if self.pending.is_some() {
            self.pending.take()
        } else {
            self.rx.recv().await
        }
    }

    pub async fn recv(&mut self) -> Option<TurnEvent> {
        self.next().await.map(|item| item.event)
    }

    pub fn try_recv(&mut self) -> Result<TurnEvent, mpsc::error::TryRecvError> {
        if let Some(item) = self.pending.take() {
            return Ok(item.event);
        }
        self.rx.try_recv().map(|item| item.event)
    }

    pub fn is_empty(&self) -> bool {
        self.pending.is_none() && self.rx.is_empty()
    }

    /// Count original events even when many small strings become one append.
    /// Never cross a non-text event, especially a boundary or retraction.
    pub fn try_coalesced(&mut self, remaining: &mut usize) -> Option<TurnEvent> {
        if *remaining == 0 {
            return None;
        }
        let mut event = self.try_recv().ok()?;
        *remaining -= 1;
        if let TurnEvent::TextDelta(text) = &mut event {
            while *remaining > 0 && text.len() < MAX_MERGED_TEXT {
                let Ok(item) = self.rx.try_recv() else {
                    break;
                };
                if let TurnEvent::TextDelta(next) = &item.event {
                    if text.len() + next.len() <= MAX_MERGED_TEXT {
                        text.push_str(next);
                        *remaining -= 1;
                        continue;
                    }
                }
                self.pending = Some(item);
                break;
            }
        }
        Some(event)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::time::{timeout, Duration};

    #[tokio::test]
    async fn admission_is_shared_across_forwarding_and_recovers_on_close() {
        for forwarded in [true, false] {
            let (tx, rx) = turn_channel();
            let mut rx = if forwarded {
                rx.forward(|_| Some(async {}))
            } else {
                rx
            };
            for _ in 0..MAX_EVENTS {
                tx.send_output(TurnEvent::TextBoundary).await.unwrap();
            }
            let blocked = tx.send_output(TurnEvent::TextBoundary);
            tokio::pin!(blocked);
            assert!(timeout(Duration::from_millis(10), &mut blocked)
                .await
                .is_err());
            tx.send(TurnEvent::TurnStarted).unwrap();
            assert!(matches!(rx.recv().await, Some(TurnEvent::TextBoundary)));
            timeout(Duration::from_secs(1), &mut blocked)
                .await
                .unwrap()
                .unwrap();
            for _ in 1..MAX_EVENTS {
                assert!(matches!(rx.recv().await, Some(TurnEvent::TextBoundary)));
            }
            assert!(matches!(rx.recv().await, Some(TurnEvent::TurnStarted)));
            assert!(matches!(rx.recv().await, Some(TurnEvent::TextBoundary)));
            tx.send_output(TurnEvent::TextDelta("x".repeat(MAX_BYTES + 1)))
                .await
                .unwrap();
            assert_eq!(tx.bytes.available_permits(), 0);
            assert!(timeout(
                Duration::from_millis(10),
                tx.send_output(TurnEvent::TextBoundary)
            )
            .await
            .is_err());
            drop(rx);
            timeout(Duration::from_secs(1), tx.tx.closed())
                .await
                .unwrap();
            assert!(tx.send_output(TurnEvent::TextBoundary).await.is_err());
        }
    }

    #[tokio::test]
    async fn cancelling_a_stalled_observer_releases_payload_and_sender() {
        let (tx, rx) = turn_channel();
        let (entered, started) = tokio::sync::oneshot::channel();
        let mut entered = Some(entered);
        let forwarded = rx.forward(move |_| {
            entered.take().unwrap().send(()).unwrap();
            Some(std::future::pending::<()>())
        });
        tx.send_output(TurnEvent::TextBoundary).await.unwrap();
        timeout(Duration::from_secs(1), started)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(tx.entries.available_permits(), MAX_EVENTS - 1);
        drop(forwarded);
        timeout(Duration::from_secs(1), tx.tx.closed())
            .await
            .unwrap();
        assert_eq!(tx.entries.available_permits(), MAX_EVENTS);
    }

    #[tokio::test]
    async fn discarded_prepared_output_returns_the_byte_budget() {
        let (tx, rx) = turn_channel();
        let publish = tx
            .prepare_output(TurnEvent::BashOutput {
                stdout: "a".repeat(4096),
                stderr: String::new(),
            })
            .await
            .unwrap();
        assert!(tx.bytes.available_permits() <= MAX_BYTES - 4096);
        drop(publish);
        assert_eq!(tx.bytes.available_permits(), MAX_BYTES);
        assert!(rx.is_empty());
    }

    #[tokio::test]
    async fn text_budget_respects_message_boundaries_and_pending_input() {
        let (tx, mut rx) = turn_channel();
        for text in ["a", "b", "c"] {
            tx.send_output(TurnEvent::TextDelta(text.into()))
                .await
                .unwrap();
        }
        tx.send_output(TurnEvent::TextBoundary).await.unwrap();
        tx.send_output(TurnEvent::TextDelta("d".into()))
            .await
            .unwrap();
        let mut left = 2;
        assert!(matches!(rx.try_coalesced(&mut left), Some(TurnEvent::TextDelta(s)) if s == "ab"));
        assert!(rx.try_coalesced(&mut left).is_none());
        left = 4;
        assert!(matches!(rx.try_coalesced(&mut left), Some(TurnEvent::TextDelta(s)) if s == "c"));
        assert!(matches!(rx.try_recv(), Ok(TurnEvent::TextBoundary)));
        assert!(matches!(rx.try_recv(), Ok(TurnEvent::TextDelta(s)) if s == "d"));
        assert!(rx.is_empty());
        assert_eq!(tx.bytes.available_permits(), MAX_BYTES);
        assert!(json_bytes(&serde_json::json!({"nested": ["x".repeat(512)]})) >= 512);
    }
}
