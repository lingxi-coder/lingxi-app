//! Volatile, foreground-only live audio alongside an already admitted Bot chat.
use super::*;

#[derive(Default)]
pub(super) struct Inbox(Mutex<Option<Stream>>);
struct Stream {
    ticket: String,
    tx: mpsc::Sender<String>,
    rx: Arc<tokio::sync::Mutex<mpsc::Receiver<String>>>,
}

fn closed() -> RpcError {
    RpcError::new(RemoteErrorCode::Closed, "Bot voice session unavailable.")
}

impl Inbox {
    pub(super) fn clear(&self) {
        self.0.lock().expect("voice").take();
    }

    fn end(&self, ticket: &str) {
        let mut owner = self.0.lock().expect("voice");
        if owner.as_ref().is_some_and(|s| s.ticket == ticket) {
            owner.take();
        }
    }

    pub(super) fn deliver(&self, params: &Value) {
        let mut owner = self.0.lock().expect("voice");
        let Some(stream) = owner.as_ref() else { return };
        if params.get("ticket").and_then(Value::as_str) != Some(&stream.ticket) {
            return;
        }
        let packet = params.to_string();
        // Do not replay old audio after backpressure or disconnect.
        if packet.len() > 65536 || stream.tx.try_send(packet).is_err() {
            owner.take();
        }
    }
}

impl SessionController {
    /// Issue a narrowly scoped live request or await the next pushed event.
    /// A blocked receiver never owns the session lock and is woken by detach.
    pub async fn bot_voice(&self, command: &str) -> Result<String, RpcError> {
        let invalid = || RpcError::new(RemoteErrorCode::InvalidParams, "Invalid voice command.");
        if command.len() > 16384 {
            return Err(invalid());
        }
        let body: Value = serde_json::from_str(command).map_err(|_| invalid())?;
        let action = body["action"].as_str().ok_or_else(invalid)?;
        let ticket = body["ticket"].as_str().unwrap_or_default();
        if !matches!(
            action,
            "probe"
                | "start"
                | "take"
                | "next"
                | "input"
                | "beat"
                | "mute"
                | "interrupt"
                | "played"
                | "release"
                | "end"
        ) || !(16..=64).contains(&ticket.len())
            || !ticket
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-')
        {
            return Err(invalid());
        }
        let inbox = &self.inner.voice;
        let opening = matches!(action, "start" | "take");
        let ending = matches!(action, "release" | "end");
        let rx = {
            let core = self.inner.core.lock().expect("core");
            require_writable(&core, self.inner.io.connected())?;
            if !core.active || (!core.foreground && !ending) {
                return Err(closed());
            }
            let mut owner = inbox.0.lock().expect("voice");
            if opening {
                if owner.is_some() {
                    return Err(closed());
                }
                let (tx, rx) = mpsc::channel(32);
                *owner = Some(Stream {
                    ticket: ticket.to_owned(),
                    tx,
                    rx: Arc::new(tokio::sync::Mutex::new(rx)),
                });
            }
            if action == "probe" || ending {
                None
            } else {
                Some(
                    owner
                        .as_ref()
                        .filter(|s| s.ticket == ticket)
                        .ok_or_else(closed)?
                        .rx
                        .clone(),
                )
            }
        };
        if action == "next" {
            let rx = rx.ok_or_else(closed)?;
            let packet = rx
                .try_lock()
                .map_err(|_| closed())?
                .recv()
                .await
                .ok_or_else(closed)?;
            let owner = inbox.0.lock().expect("voice");
            if !owner.as_ref().is_some_and(|s| Arc::ptr_eq(&s.rx, &rx)) {
                return Err(closed());
            }
            return Ok(packet);
        }
        if ending {
            inbox.end(ticket);
        }
        // The host may first wait 30 seconds for a native confirmation.
        // Keep media and stop RPCs on their short deadline.
        let timeout = Duration::from_secs(if action == "start" { 45 } else { 10 });
        let params = json!({"session_id":self.inner.session_id, "command":body});
        let response = self
            .inner
            .io
            .request("bot.voice", Some(params), Some(timeout))
            .await;
        if opening && (response.is_err() || !response.as_ref().is_ok_and(|v| v["accepted"] == true))
        {
            inbox.end(ticket);
        }
        response.map(|v| v.to_string())
    }
}
