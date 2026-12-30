//! RTDB uses only the event name and joined data fields of a Server-Sent Event.
//! A single subscription owns the response, the unread part of its current chunk,
//! and any CRLF that straddles two chunks.

use bytes::Bytes;

// Bound a partial message even when a peer never sends the terminating blank line.
// The Bridge client uses a 32 Mi character limit for its text representation.
const MAX_MESSAGE_BYTES: usize = 32 * 1024 * 1024;
const YIELD_AFTER_BYTES: usize = 64 * 1024;

#[derive(Default)]
pub(super) struct Event {
    pub(super) kind: String,
    pub(super) data: String,
}

pub(super) struct Events {
    response: reqwest::Response,
    chunk: Bytes,
    skip_lf: bool,
    first_line: bool,
}

impl Events {
    pub(super) fn new(response: reqwest::Response) -> Self {
        Self {
            response,
            chunk: Bytes::new(),
            skip_lf: false,
            first_line: true,
        }
    }

    // The caller reconnects on EOF, transport errors, malformed UTF-8 or an
    // oversized message. Never dispatch a partial event on disconnection.
    pub(super) async fn next(&mut self) -> Option<Event> {
        let mut message = Event::default();
        let mut line = Vec::new();
        let mut processed = 0;
        loop {
            // A stream of ready comments or empty lines might never dispatch.
            // Let the caller poll cancellation, reconnect and the idle timer.
            if processed >= YIELD_AFTER_BYTES {
                tokio::task::yield_now().await;
                processed = 0;
            }
            if self.chunk.is_empty() {
                self.chunk = self.response.chunk().await.ok()??;
                if self.chunk.is_empty() {
                    tokio::task::yield_now().await;
                    continue;
                }
            }
            if std::mem::take(&mut self.skip_lf) && self.chunk[0] == b'\n' {
                self.chunk = self.chunk.slice(1..);
                continue;
            }
            let scan = self.chunk.len().min(YIELD_AFTER_BYTES - processed);
            let end = self.chunk[..scan]
                .iter()
                .position(|b| matches!(b, b'\r' | b'\n'));
            let n = end.unwrap_or(scan);
            processed += n + usize::from(end.is_some());
            if line.len() + message.data.len() + message.kind.len() + n > MAX_MESSAGE_BYTES {
                return None;
            }
            line.extend_from_slice(&self.chunk.split_to(n));
            if end.is_none() {
                continue;
            }
            self.skip_lf = self.chunk[0] == b'\r';
            self.chunk = self.chunk.slice(1..);

            // Decode complete lines so chunk boundaries never split a scalar.
            let mut text = std::str::from_utf8(&line).ok()?;
            if std::mem::take(&mut self.first_line) {
                text = text.trim_start_matches('\u{feff}');
            }
            if text.is_empty() {
                // Each data field, including an empty one, appends one LF.
                if message.data.pop().is_some() {
                    return Some(message);
                }
                message.kind.clear();
            } else {
                let (field, value) = text.split_once(':').unwrap_or((text, ""));
                let value = value.strip_prefix(' ').unwrap_or(value);
                match field {
                    "event" => value.clone_into(&mut message.kind),
                    "data" => {
                        message.data.push_str(value);
                        message.data.push('\n');
                    }
                    _ => {}
                }
            }
            line.clear();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stream(chunks: Vec<Bytes>) -> Events {
        let chunks = futures_util::stream::iter(chunks.into_iter().map(Ok::<_, std::io::Error>));
        Events::new(http::Response::new(reqwest::Body::wrap_stream(chunks)).into())
    }

    #[tokio::test]
    async fn mixed_endings_and_multiline_data_at_every_chunk_boundary() {
        let body = Bytes::from_static(
            ":\r\nevent: cancel\r\n\r\nid: 2\revent: put\nevent:patch\r\ndata:  你\rdata\ndata:好\r\rdata:\n\n"
                .as_bytes(),
        );
        for split in 0..=body.len() {
            let mut input = stream(vec![body.slice(..split), Bytes::new(), body.slice(split..)]);
            let patch = input.next().await.unwrap();
            assert_eq!(patch.kind, "patch");
            assert_eq!(patch.data, " 你\n\n好");
            let unnamed = input.next().await.unwrap();
            assert!(unnamed.kind.is_empty());
            assert!(unnamed.data.is_empty());
            assert!(input.next().await.is_none());
        }
    }

    #[tokio::test]
    async fn sse_preamble_preserves_partial_matches_and_later_boms() {
        let mut input = stream(vec![
            Bytes::from_static(b"\xef\xbb"),
            Bytes::new(),
            Bytes::from_static(
                b"\x80event: cancel\ndata: ok\n\nevent: put\ndata: \xef\xbb\xbf\n\n",
            ),
        ]);
        let first = input.next().await.unwrap();
        assert!(first.kind.is_empty());
        assert_eq!(first.data, "ok");
        let second = input.next().await.unwrap();
        assert_eq!(second.kind, "put");
        assert_eq!(second.data, "\u{feff}");
    }

    #[tokio::test]
    async fn invalid_utf8_and_truncated_events_do_not_dispatch() {
        for body in [
            &b"event: cancel\ndata: ok\n"[..],
            b"event: put\ndata: \xff\n\n",
            b"event: patch\ndata: 1\r\n",
        ] {
            let mut input = stream(vec![Bytes::from_static(body)]);
            assert!(input.next().await.is_none());
        }
    }

    #[tokio::test]
    async fn ready_comments_yield_to_the_caller_before_the_next_event() {
        let comments = ": ignore\n".repeat(YIELD_AFTER_BYTES / 8);
        let mut input = stream(vec![Bytes::from(format!("{comments}data: next\n\n"))]);
        let mut read = Box::pin(input.next());
        assert!(futures_util::poll!(&mut read).is_pending());
        assert_eq!(read.await.unwrap().data, "next");
    }

    #[tokio::test]
    async fn oversized_message_is_rejected_across_data_lines() {
        let mut chunks = vec![Bytes::from_static(b"event: put\n")];
        let field = Bytes::from(format!("data: {}\n", "x".repeat(1024 * 1024)));
        chunks.extend(std::iter::repeat_n(
            field,
            MAX_MESSAGE_BYTES / (1024 * 1024),
        ));
        chunks.push(Bytes::from_static(b"\n"));
        assert!(stream(chunks).next().await.is_none());
    }
}
