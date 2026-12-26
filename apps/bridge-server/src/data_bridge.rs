//! The Agent data tools' host over the existing authenticated Desktop connection: each call goes to Electron as a
//! `data_request` event and comes back as a `data_response` command. Electron runs it with the signed-in owner's authority.
use crate::audio_bridge::AudioRequestSink;
use crate::tool_request_order::{ToolConnection, ToolRequestOrder};
use async_trait::async_trait;
use client::protocol::events::ClientEvent;
use serde_json::Value;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;
use tool_data::{DataCall, DataError, DataHost, DESKTOP_TIMEOUT, RESULT_BYTES};

type Pending = Arc<Mutex<HashMap<String, oneshot::Sender<Result<Value, DataError>>>>>;

/// Request half injected into the runtime's data tools.
pub struct DataBridge {
    sink: Arc<dyn AudioRequestSink>,
    order: ToolRequestOrder,
    pending: Pending,
    connection: ToolConnection,
}

/// Completion half owned by exactly one authenticated bridge connection.
#[derive(Clone)]
pub struct DataResponder {
    pending: Pending,
    connection: ToolConnection,
}

/// Data calls share the connection's existing event sink with audio, media and Decision.
pub fn new_data_bridge(sink: Arc<dyn AudioRequestSink>) -> (Arc<DataBridge>, DataResponder) {
    let pending = Arc::new(Mutex::new(HashMap::new()));
    let connection = ToolConnection::default();
    (
        Arc::new(DataBridge {
            sink,
            order: ToolRequestOrder::new(),
            pending: pending.clone(),
            connection: connection.clone(),
        }),
        DataResponder {
            pending,
            connection,
        },
    )
}

fn lock(
    pending: &Pending,
) -> std::sync::MutexGuard<'_, HashMap<String, oneshot::Sender<Result<Value, DataError>>>> {
    pending.lock().unwrap_or_else(|e| e.into_inner())
}

/// `{"result": …}` or `{"error": {"code", "message"?}}`.
fn reply(result_json: &str) -> Result<Value, DataError> {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Refusal {
        code: String,
        message: Option<String>,
    }
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Reply {
        #[serde(default)]
        result: Option<Value>,
        #[serde(default)]
        error: Option<Refusal>,
    }
    let invalid = || DataError::Refused {
        code: "DATA_UNAVAILABLE".into(),
        message: None,
    };
    // The result envelope is a little larger than the result itself.
    if result_json.len() > RESULT_BYTES + 1024 {
        return Err(DataError::Refused {
            code: "DATA_CAPACITY".into(),
            message: None,
        });
    }
    match serde_json::from_str::<Reply>(result_json).map_err(|_| invalid())? {
        Reply {
            result: Some(result),
            error: None,
        } => Ok(result),
        Reply {
            result: None,
            error: Some(Refusal { code, message }),
        } => match code.as_str() {
            "DATA_CANCELLED" => Err(DataError::Cancelled),
            "DATA_TIMEOUT" => Err(DataError::Timeout),
            "DATA_SIGNED_OUT" | "DATA_UNAVAILABLE" => Err(DataError::Unavailable),
            _ => Err(DataError::Refused { code, message }),
        },
        _ => Err(invalid()),
    }
}

impl DataResponder {
    /// IDs are scoped to this connection; late and duplicate replies are ignored.
    pub fn resolve(&self, request_id: &str, result_json: &str) -> bool {
        let Some(sender) = lock(&self.pending).remove(request_id) else {
            return false;
        };
        sender.send(reply(result_json)).is_ok()
    }

    /// Connection teardown ends every call; none is replayed.
    pub fn drain(&self) {
        self.connection.retire();
        lock(&self.pending).clear();
    }
}

struct PendingCall {
    runtime: tokio::runtime::Handle,
    request_id: String,
    pending: Pending,
    sink: Arc<dyn AudioRequestSink>,
}
impl Drop for PendingCall {
    fn drop(&mut self) {
        if lock(&self.pending).remove(&self.request_id).is_some() {
            let sink = self.sink.clone();
            let request_id = self.request_id.clone();
            // Also runs when the tool dispatcher drops this future on interrupt.
            self.runtime.spawn(async move {
                sink.emit_request(ClientEvent::DataCancel { request_id })
                    .await;
            });
        }
    }
}

#[async_trait]
impl DataHost for DataBridge {
    async fn call(
        &self,
        call: DataCall,
        cancellation: CancellationToken,
    ) -> Result<Value, DataError> {
        if cancellation.is_cancelled() {
            return Err(DataError::Cancelled);
        }
        let call_json = serde_json::to_string(&call).map_err(|_| DataError::Unavailable)?;
        let retired = self.connection.current();
        let _permit = self
            .order
            .slots
            .try_acquire()
            .map_err(|_| DataError::Refused {
                code: "DATA_BUSY".into(),
                message: None,
            })?;
        let operation = async {
            let (request_id, sending) = self.order.next().await.ok_or(DataError::Unavailable)?;
            let (tx, rx) = oneshot::channel();
            self.pending
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(request_id.clone(), tx);
            let _guard = PendingCall {
                runtime: tokio::runtime::Handle::current(),
                request_id: request_id.clone(),
                pending: self.pending.clone(),
                sink: self.sink.clone(),
            };
            if !self
                .sink
                .emit_request(ClientEvent::DataRequest {
                    request_id,
                    call_json,
                    timeout_ms: DESKTOP_TIMEOUT.as_millis() as u64,
                })
                .await
            {
                return Err(DataError::Unavailable);
            }
            drop(sending);
            rx.await.map_err(|_| DataError::Unavailable)?
        };
        tokio::select! {
            biased;
            _ = retired.cancelled() => Err(DataError::Unavailable),
            _ = cancellation.cancelled() => Err(DataError::Cancelled),
            result = tokio::time::timeout(DESKTOP_TIMEOUT, operation) => result.map_err(|_| DataError::Timeout)?,
        }
    }
}

#[cfg(test)]
#[path = "data_bridge/tests.rs"]
mod tests;
