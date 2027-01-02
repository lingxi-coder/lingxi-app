//! One temporary, foreground-only Bot desktop grant. No general session RPC,
//! chat transcript, persistent device identity or remote-control handles escape.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, watch};
use tokio::time::{sleep_until, timeout, Instant};
use tokio_util::sync::CancellationToken;
use unicode_general_category::{get_general_category, GeneralCategory};

use crate::connection::{
    ConnectionListener, ConnectionPhase, ConnectionState, ViewerConnection, ViewerConnectionDeps,
};

pub(crate) const METHOD: &str = "bot.desktop";
pub(crate) const STATE: &str = "bot.desktop.state";
const VERSION: u64 = 3;
const MAX_SAFE: u64 = (1 << 53) - 1;
const RPC_TIMEOUT: Duration = Duration::from_secs(4);
const HEARTBEAT: Duration = Duration::from_secs(3);
const STOP_TIMEOUT: Duration = Duration::from_secs(20);

fn valid_text(text: &str, limit: usize) -> bool {
    !text.trim().is_empty()
        && text.encode_utf16().count() <= limit
        && !text
            .chars()
            .any(|c| c.is_control() || get_general_category(c) == GeneralCategory::Format)
}

/// Sanitized local projection. Sequence numbers are meaningful only on this exact grant.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DesktopState {
    /// Local observation cursor, including connection and stop transitions.
    pub change: u64,
    /// Pairing code, visible only while awaiting a fresh approval.
    pub code: Option<String>,
    /// Executor displayed by the owner of the target computer.
    pub executor: String,
    /// Monotonic task sequence on the approved link.
    pub seq: u64,
    /// Connection or task phase. An unconfirmed stop is still busy.
    pub phase: &'static str,
    /// Whether the executor is occupied by unrelated work.
    pub occupied: bool,
    /// The mode agreed on at launch, never changed by a push.
    pub observe_only: bool,
    /// Count of blocked operations reported by the target.
    pub blocked: u64,
    /// Whether the owner can request a new task.
    pub can_start: bool,
    /// Whether the current task can be stopped or its stop retried.
    pub can_stop: bool,
    /// A revoked grant may deliver a final stop receipt but cannot run another task.
    pub revoked: bool,
}

impl Default for DesktopState {
    fn default() -> Self {
        Self {
            change: 1,
            code: None,
            executor: String::new(),
            seq: 0,
            phase: "connecting",
            occupied: false,
            observe_only: true,
            blocked: 0,
            can_start: false,
            can_stop: false,
            revoked: false,
        }
    }
}

impl DesktopState {
    fn busy(&self) -> bool {
        self.seq > 0 && !matches!(self.phase, "ended" | "stopped" | "failed" | "interrupted")
    }
}

enum Event {
    Connection(ConnectionState),
    Push(Value),
    Start {
        change: u64,
        task: String,
        observe_only: bool,
        accepted: oneshot::Sender<bool>,
    },
    Stop {
        seq: u64,
        accepted: oneshot::Sender<bool>,
    },
}

struct Relay(mpsc::Sender<Event>, CancellationToken);
impl Relay {
    fn emit(&self, event: Event) {
        // Dropping a state change could hide a terminal receipt. End the grant instead.
        if self.0.try_send(event).is_err() {
            self.1.cancel();
        }
    }
}
impl ConnectionListener for Relay {
    fn on_state(&self, state: &ConnectionState) {
        self.emit(Event::Connection(state.clone()));
    }
    fn on_notification(&self, method: &str, params: &Value) {
        if method == STATE {
            self.emit(Event::Push(params.clone()));
        }
    }
}

/// An unshareable session capability. Dropping it permanently withdraws permission.
pub struct DesktopLink {
    events: mpsc::Sender<Event>,
    state: watch::Receiver<DesktopState>,
    cancel: CancellationToken,
}

impl Drop for DesktopLink {
    fn drop(&mut self) {
        self.revoke();
    }
}

impl DesktopLink {
    /// Start a fresh tunnel. Neither previous device approval nor a saved viewer
    /// identity authorizes this role. The caller controls the account lifetime.
    pub fn connect(deps: ViewerConnectionDeps, cancel: CancellationToken) -> Self {
        let connection = ViewerConnection::desktop(deps);
        let (events, rx) = mpsc::channel(32);
        let (output, state) = watch::channel(DesktopState::default());
        connection.add_listener(Arc::new(Relay(events.clone(), cancel.clone())));
        let actor = Actor {
            connection,
            cancel: cancel.clone(),
            output,
            snapshot: DesktopState::default(),
            revision: 0,
            next_heartbeat: None,
            stop_deadline: None,
        };
        tokio::spawn(actor.run(rx));
        Self {
            events,
            state,
            cancel,
        }
    }

    /// Suspend until there is a new displayable state or the grant has closed.
    pub async fn changed(&self, after: u64) -> DesktopState {
        let mut rx = self.state.clone();
        // A cloned receiver inherits its original (unread) cursor. Mark this
        // exact value seen before sleeping, or a caller can see it twice.
        if rx.borrow_and_update().change == after {
            let _ = rx.changed().await;
        }
        let result = rx.borrow().clone();
        result
    }

    /// Admit one explicit start against the view the user confirmed. Never replay a task.
    pub async fn start(&self, change: u64, task: String, observe_only: bool) -> bool {
        if self.cancel.is_cancelled() || !valid_text(&task, 1200) {
            return false;
        }
        let (accepted, rx) = oneshot::channel();
        self.events
            .try_send(Event::Start {
                change,
                task,
                observe_only,
                accepted,
            })
            .is_ok()
            && rx.await.unwrap_or(false)
    }

    /// Stop the selected task only. A true result means requested, not confirmed.
    pub async fn stop(&self, seq: u64) -> bool {
        if self.cancel.is_cancelled() {
            return false;
        }
        let (accepted, rx) = oneshot::channel();
        self.events.try_send(Event::Stop { seq, accepted }).is_ok() && rx.await.unwrap_or(false)
    }

    /// Disable admission immediately, then drain only the current task's stop receipt.
    pub fn revoke(&self) {
        self.cancel.cancel();
    }
}

struct Actor {
    connection: ViewerConnection,
    cancel: CancellationToken,
    output: watch::Sender<DesktopState>,
    snapshot: DesktopState,
    revision: u64,
    next_heartbeat: Option<Instant>,
    stop_deadline: Option<Instant>,
}

fn counter(raw: &Value, key: &str) -> Result<u64, ()> {
    raw[key].as_u64().filter(|n| *n <= MAX_SAFE).ok_or(())
}

fn envelope(raw: &Value) -> Result<(u64, u64), ()> {
    if raw["version"] != VERSION || raw.get("closed").is_some_and(|v| v != false) {
        return Err(());
    }
    let revision = counter(raw, "revision")?;
    if revision == 0 {
        return Err(());
    }
    Ok((counter(raw, "seq")?, revision))
}

impl Actor {
    fn publish(&mut self) {
        let s = &mut self.snapshot;
        s.can_start =
            !s.revoked && !s.occupied && !s.busy() && self.revision > 0 && s.seq < MAX_SAFE;
        s.can_stop = !s.revoked && s.busy() && s.phase != "stopping";
        s.change += 1;
        self.output.send_replace(s.clone());
    }

    fn apply(&mut self, raw: &Value) -> Result<(), ()> {
        let (seq, revision) = envelope(raw)?;
        let s = &mut self.snapshot;
        if seq > s.seq {
            return Err(());
        }
        if seq < s.seq || revision <= self.revision {
            return Ok(());
        }
        let executor = raw["executor"]
            .as_str()
            .filter(|name| valid_text(name, 256))
            .ok_or(())?;
        if !s.executor.is_empty() && executor != s.executor {
            return Err(());
        }
        let occupied = raw["occupied"].as_bool().ok_or(())?;
        let blocked = counter(raw, "blocked")?;
        let phase = if seq == 0 {
            if raw.get("phase").is_some() {
                return Err(());
            }
            "ready"
        } else {
            if raw["observeOnly"].as_bool() != Some(s.observe_only) {
                return Err(());
            }
            let phases = [
                "confirm",
                "working",
                "observing",
                "acting",
                "approval",
                "stopping",
                "unconfirmed",
                "ended",
                "stopped",
                "failed",
                "interrupted",
            ];
            phases.into_iter().find(|&p| raw["phase"] == p).ok_or(())?
        };
        self.revision = revision;
        // Neither a late progress push nor a second stop acknowledgement proves completion.
        if matches!(s.phase, "stopping" | "unconfirmed")
            && matches!(
                phase,
                "confirm" | "working" | "observing" | "acting" | "approval"
            )
        {
            return Ok(());
        }
        if seq > 0 && !s.busy() && phase != s.phase {
            return Err(());
        }
        if phase == "interrupted" {
            return Err(());
        }
        s.executor = executor.to_owned();
        s.occupied = occupied;
        s.phase = phase;
        s.blocked = blocked;
        s.code = None;
        if !s.busy() || matches!(phase, "stopping" | "unconfirmed") {
            self.next_heartbeat = None;
        }
        if phase == "stopping" {
            self.stop_deadline
                .get_or_insert_with(|| Instant::now() + STOP_TIMEOUT);
        } else {
            self.stop_deadline = None;
        }
        self.publish();
        Ok(())
    }

    async fn request(&self, action: &str, task: Option<&str>) -> Result<Value, ()> {
        let mut params = json!({"version": VERSION, "action": action, "seq": self.snapshot.seq});
        if let Some(text) = task {
            params["task"] = Value::from(text);
            params["observeOnly"] = Value::from(self.snapshot.observe_only);
        }
        self.connection
            .request(METHOD, Some(params), Some(RPC_TIMEOUT))
            .await
            .map_err(|_| ())
    }

    async fn send_state(&mut self, action: &str, task: Option<&str>) -> Result<(), ()> {
        let raw = self.request(action, task).await?;
        let (seq, _) = envelope(&raw)?;
        if seq != self.snapshot.seq {
            return Err(());
        }
        self.apply(&raw)
    }

    async fn heartbeat(&mut self) -> Result<(), ()> {
        let raw = self.request("heartbeat", None).await?;
        let (seq, revision) = envelope(&raw)?;
        if seq != self.snapshot.seq {
            return Err(());
        }
        self.next_heartbeat = Some(Instant::now() + HEARTBEAT);
        if revision > self.revision {
            self.send_state("subscribe", None).await?;
            if self.revision < revision {
                return Err(());
            }
        }
        Ok(())
    }

    async fn handle(&mut self, event: Event) -> Result<(), ()> {
        match event {
            Event::Connection(state) => match state.phase {
                ConnectionPhase::Connecting => {}
                ConnectionPhase::AwaitingApproval => {
                    self.snapshot.phase = "pairing";
                    self.snapshot.code = state.pairing_code;
                    self.publish();
                }
                ConnectionPhase::Ready if self.snapshot.phase == "pairing" => {
                    self.send_state("subscribe", None).await?;
                }
                _ => return Err(()),
            },
            // A push cannot substitute for pairing and the initial subscription.
            Event::Push(_) if self.revision == 0 => return Err(()),
            Event::Push(raw) => self.apply(&raw)?,
            Event::Start {
                change,
                task,
                observe_only,
                accepted,
            } => {
                if self.cancel.is_cancelled()
                    || self.connection.state().phase != ConnectionPhase::Ready
                    || !self.snapshot.can_start
                    || change != self.snapshot.change
                    || accepted.send(true).is_err()
                {
                    return Ok(());
                }
                self.snapshot.seq += 1;
                self.snapshot.observe_only = observe_only;
                self.snapshot.blocked = 0;
                self.snapshot.phase = "confirm";
                self.next_heartbeat = Some(Instant::now() + HEARTBEAT);
                self.publish();
                self.send_state("start", Some(&task)).await?;
            }
            Event::Stop { seq, accepted } => {
                if !self.snapshot.can_stop
                    || seq != self.snapshot.seq
                    || accepted.send(true).is_err()
                {
                    return Ok(());
                }
                self.stop().await?;
            }
        }
        Ok(())
    }

    async fn stop(&mut self) -> Result<(), ()> {
        self.snapshot.phase = "stopping";
        self.next_heartbeat = None;
        self.stop_deadline = Some(Instant::now() + STOP_TIMEOUT);
        self.publish();
        self.send_state("stop", None).await
    }

    async fn supervise(&mut self, rx: &mut mpsc::Receiver<Event>) -> Result<(), ()> {
        loop {
            let deadline = self.next_heartbeat.or(self.stop_deadline);
            tokio::select! {
                biased;
                _ = sleep_until(deadline.unwrap_or_else(Instant::now)), if deadline.is_some() => {
                    if self.next_heartbeat.is_some() { self.heartbeat().await?; }
                    else {
                        self.stop_deadline = None;
                        self.snapshot.phase = "unconfirmed";
                        self.publish();
                    }
                }
                event = rx.recv() => self.handle(event.ok_or(())?).await?,
            }
        }
    }

    async fn withdraw(&mut self, rx: &mut mpsc::Receiver<Event>) -> Result<(), ()> {
        self.snapshot.revoked = true;
        if !self.snapshot.busy() {
            return Ok(());
        }
        self.stop().await?;
        while self.snapshot.phase == "stopping" {
            match rx.recv().await.ok_or(())? {
                // A push cannot substitute for pairing and the initial subscription.
                Event::Push(_) if self.revision == 0 => return Err(()),
                Event::Push(raw) => self.apply(&raw)?,
                Event::Connection(_) => return Err(()),
                _ => {}
            }
        }
        Ok(())
    }

    async fn run(mut self, mut rx: mpsc::Receiver<Event>) {
        let cancel = self.cancel.clone();
        if !cancel.is_cancelled() {
            self.connection.start();
        }
        tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                let _ = timeout(STOP_TIMEOUT,self.withdraw(&mut rx)).await;
            }
            _ = self.supervise(&mut rx) => {}
        }
        self.connection.stop();
        self.snapshot.revoked = true;
        self.snapshot.code = None;
        self.snapshot.phase = match self.snapshot.phase {
            "stopping" | "unconfirmed" => "unconfirmed",
            "ended" | "stopped" | "failed" => self.snapshot.phase,
            _ if cancel.is_cancelled() && !self.snapshot.busy() => "revoked",
            _ => "interrupted",
        };
        self.publish();
    }
}
