//! Desktop data and decision request ordering, one instance per connection and tool.
use tokio::sync::{Mutex, MutexGuard, Semaphore};
use uuid::Uuid;

pub(crate) struct ToolRequestOrder {
    // Bound queued emitters as well as calls awaiting a response.
    pub(crate) slots: Semaphore,
    serial: Mutex<u64>,
}

impl ToolRequestOrder {
    pub(crate) fn new() -> Self {
        Self {
            slots: Semaphore::new(8),
            serial: Mutex::new(0),
        }
    }

    /// Keep this guard through the enqueue, never through the reply. A cancelled
    /// send may leave a gap, but a later request can never overtake an earlier one.
    pub(crate) async fn next(&self) -> Option<(String, MutexGuard<'_, u64>)> {
        let mut sequence = self.serial.lock().await;
        if *sequence >= (1 << 48) - 1 {
            return None;
        }
        *sequence += 1;
        // UUIDv8 keeps the 36-character transport shape and preserves 74 random
        // bits. Electron recognizes the first 48 bits as a safe-integer sequence.
        let mut bytes = Uuid::new_v4().into_bytes();
        bytes[..6].copy_from_slice(&sequence.to_be_bytes()[2..]);
        bytes[6] = (bytes[6] & 0x0f) | 0x80;
        Some((Uuid::from_bytes(bytes).to_string(), sequence))
    }
}

/// A pump can serve successive sockets. Retire pending and queued callers on
/// disconnect without permanently disabling calls from the next socket.
#[derive(Clone, Default)]
pub(crate) struct ToolConnection(
    std::sync::Arc<std::sync::Mutex<tokio_util::sync::CancellationToken>>,
);

impl ToolConnection {
    pub(crate) fn current(&self) -> tokio_util::sync::CancellationToken {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
    pub(crate) fn retire(&self) {
        let old = std::mem::take(&mut *self.0.lock().unwrap_or_else(|e| e.into_inner()));
        old.cancel();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn ids_survive_long_sessions_and_never_wrap() {
        let order = ToolRequestOrder::new();
        for sequence in 1..=4100_u64 {
            let (id, _guard) = order.next().await.unwrap();
            assert!(id.starts_with(&format!("00000000-{sequence:04x}-8")));
            assert_eq!(Uuid::parse_str(&id).unwrap().get_version_num(), 8);
        }
        *order.serial.lock().await = (1 << 48) - 1;
        assert!(order.next().await.is_none());
    }
}
