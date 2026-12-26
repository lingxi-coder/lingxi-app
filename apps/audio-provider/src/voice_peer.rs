//! Microphone & playout remain with the native audio owner. The peer has no
//! account access, no device access and no video, file or RPC channels.
use async_trait::async_trait;
use bytes::Bytes;
use futures::{stream, StreamExt};
use lingxi_webrtc_core::{AnswerOutcome, RtcSession};
use llm_runtime::services::sdk::{providers::openai::codex_voice::VoicePeer, realtime::*};
use std::{
    collections::VecDeque,
    time::{Duration, Instant},
};
use tokio::sync::mpsc;

#[cfg(test)]
mod loopback;

const RATE: u32 = 24000;
const SAMPLES: usize = 480; // Opus packets are 20 ms. RTP has a separate 48 kHz clock.
fn failed<T>(_: T) -> RealtimeError {
    RealtimeError::Transport {
        message: "voice WebRTC transport failed".into(),
    }
}

pub(crate) struct Peer(RtcSession);
impl Peer {
    pub(crate) async fn create() -> Result<Self, RealtimeError> {
        Ok(Self(RtcSession::voice_offer_peer().await.map_err(failed)?))
    }
}
#[async_trait]
impl VoicePeer for Peer {
    async fn offer(&mut self) -> Result<String, RealtimeError> {
        self.0.offer().await.map_err(failed)
    }
    async fn accept(self: Box<Self>, answer: String) -> Result<RealtimeConnection, RealtimeError> {
        let mut peer = self.0;
        if !matches!(
            peer.apply_answer(answer).await.map_err(failed)?,
            AnswerOutcome::Ready
        ) {
            return Err(failed(()));
        }
        peer.set_playback_suppressed(false).map_err(failed)?;
        let (tx, rx) = mpsc::channel(crate::realtime::INPUT_CAPACITY);
        // A full media burst need not displace session events.
        let (output, input) = mpsc::channel(64);
        let task = tokio::spawn(async move {
            let result = pump(&mut peer, rx, &output).await;
            if let Err(e) = result {
                let _ = output.try_send(Err(e));
            }
            let _ = peer.close().await;
        });
        Ok(RealtimeConnection {
            outbound: Box::new(Microphone { tx, task }),
            inbound: stream::unfold(input, |mut s| async move { s.recv().await.map(|x| (x, s)) })
                .boxed(),
        })
    }
}

struct Microphone {
    tx: mpsc::Sender<Bytes>,
    task: tokio::task::JoinHandle<()>,
}
impl Drop for Microphone {
    fn drop(&mut self) {
        self.task.abort()
    }
}
#[async_trait]
impl RealtimeSink for Microphone {
    async fn send(&mut self, frame: RealtimeFrame) -> Result<(), RealtimeError> {
        let RealtimeFrame::Binary(bytes) = frame else {
            return Err(failed(()));
        };
        if bytes.is_empty() || !bytes.len().is_multiple_of(2) || bytes.len() > RATE as usize * 2 {
            return Err(failed(()));
        }
        self.tx.send(bytes).await.map_err(failed)
    }
    async fn ping(&mut self, _: Bytes) -> Result<(), RealtimeError> {
        Err(failed(()))
    }
    fn abort(&mut self) {
        self.task.abort()
    }
    async fn close(&mut self, _: RealtimeClose) -> Result<(), RealtimeError> {
        self.task.abort();
        let _ = (&mut self.task).await;
        Ok(())
    }
}

const PERIOD: Duration = Duration::from_millis(20);
const BURST: usize = 4;

// The native tap is not synchronized to the Opus packet clock. Keep partial
// frames together and bound the queue by *time*, independent of callback size.
#[derive(Default)]
struct Capture {
    pcm: VecDeque<i16>,
    held_tail: bool,
    padded: usize,
    trimmed: bool,
}

impl Capture {
    fn append(&mut self, bytes: &[u8]) {
        self.pcm.extend(
            bytes
                .chunks_exact(2)
                .map(|p| i16::from_le_bytes([p[0], p[1]])),
        );
        // A late tap may deliver quiet slots already covered by generated
        // silence. Retire only that overlap, leaving 40ms for normal jitter.
        while self.padded > 0 && self.pcm.len() >= 3 * SAMPLES {
            if !self
                .pcm
                .iter()
                .take(SAMPLES)
                .all(|s| s.unsigned_abs() <= 32)
            {
                self.padded = 0;
                break;
            }
            self.pcm.drain(..SAMPLES);
            self.padded -= 1;
        }
        let excess = self.pcm.len().saturating_sub(RATE as usize);
        if excess > 0 {
            self.pcm.drain(..excess.div_ceil(SAMPLES) * SAMPLES);
            if !self.trimmed {
                tracing::warn!("codex_voice microphone_backlog");
                self.trimmed = true;
            }
        }
    }

    fn frame(&mut self) -> [i16; SAMPLES] {
        let mut frame = [0; SAMPLES];
        let len = self.pcm.len().min(SAMPLES);
        // Wait one slot for the rest of a split tap. Still send silence on
        // schedule, and flush a final partial frame if capture then stops.
        if len == 0 || (len < SAMPLES && !self.held_tail) {
            self.held_tail = len != 0;
            self.padded = (self.padded + 1).min(RATE as usize / SAMPLES);
        } else {
            self.held_tail = false;
            self.padded = 0;
            for (out, sample) in frame.iter_mut().zip(self.pcm.drain(..len)) {
                *out = sample;
            }
        }
        frame
    }

    fn due(&self, next: Instant, now: Instant) -> (Instant, usize) {
        // Recover missed slots only for real audio. Skip stale silence and
        // limit each batch so receiving and cancellation still get a turn.
        let elapsed = now.saturating_duration_since(next);
        let periods = elapsed.as_nanos() / PERIOD.as_nanos();
        let available = (self.pcm.len() / SAMPLES).max(1);
        let slots = available.min(periods as usize + 1);
        let latest = now - Duration::from_nanos((elapsed.as_nanos() % PERIOD.as_nanos()) as u64);
        (latest - PERIOD * (slots - 1) as u32, slots.min(BURST))
    }
}

fn fault(stage: &'static str) -> RealtimeError {
    tracing::warn!("codex_voice {stage}");
    failed(())
}

async fn pump(
    peer: &mut RtcSession,
    mut input: mpsc::Receiver<Bytes>,
    output: &mpsc::Sender<Result<RealtimeFrame, RealtimeError>>,
) -> Result<(), RealtimeError> {
    let mut encoder = opus::Encoder::new(RATE, opus::Channels::Mono, opus::Application::Voip)
        .map_err(|_| fault("encoder_init"))?;
    let mut decoder =
        opus::Decoder::new(RATE, opus::Channels::Mono).map_err(|_| fault("decoder_init"))?;
    let mut pending = Capture::default();
    let mut next = Instant::now();
    let mut last: Option<u16> = None;
    let mut samples = [0i16; SAMPLES * 6];
    let mut sent_signal = false;
    loop {
        tokio::select! {
            _ = output.closed() => return Ok(()),
            _ = tokio::time::sleep_until(next.into()) => {}
        }
        if !peer.is_ready() {
            return Err(fault("peer_lost"));
        }
        if peer.receive_overflowed() {
            return Err(fault("event_overflow"));
        }
        // Drain the tap before calculating missed slots, even when both
        // the timer and a backlog of user audio become ready at once.
        for _ in 0..input.max_capacity() {
            match input.try_recv() {
                Ok(bytes) => pending.append(&bytes),
                Err(mpsc::error::TryRecvError::Empty) => break,
                Err(mpsc::error::TryRecvError::Disconnected) => return Ok(()),
            }
        }
        // Reserve *before* dequeue. The SDK driver handles both directions,
        // so waiting for it here could also block its microphone sender.
        while let Ok(slot) = output.try_reserve() {
            let Some(event) = peer.try_receive() else {
                break;
            };
            if !event.is_string || event.data.is_empty() || event.data.len() > 64 * 1024 {
                return Err(fault("invalid_event"));
            }
            slot.send(Ok(RealtimeFrame::Text(event.data.freeze())));
        }

        let (start, count) = pending.due(next, Instant::now());
        next = start;
        for _ in 0..count {
            let frame = pending.frame();
            let opus = encoder
                .encode_vec(&frame, 1500)
                .map_err(|_| fault("encode_failed"))?;
            peer.send_opus(opus, next)
                .await
                .map_err(|_| fault("rtp_send_failed"))?;
            next += PERIOD;
            if !sent_signal
                && frame.iter().map(|&s| f64::from(s).powi(2)).sum::<f64>()
                    >= (0.015_f64 * 32768.0).powi(2) * SAMPLES as f64
            {
                tracing::info!("codex_voice input_rtp_signal");
                sent_signal = true;
            }
        }

        while let Ok(slot) = output.try_reserve() {
            let Some((seq, packet)) = peer.take_opus().map_err(|_| fault("rtp_receive_failed"))?
            else {
                break;
            };
            if last.is_some_and(|prev| seq == prev || seq.wrapping_sub(prev) > 0x7fff)
                || packet.is_empty()
            {
                continue;
            }
            if last.is_none() {
                tracing::info!("codex_voice reply_rtp");
            }
            last = Some(seq);
            let n = decoder
                .decode(&packet, &mut samples, false)
                .map_err(|_| fault("decode_failed"))?;
            if n > 0 {
                let pcm: Vec<u8> = samples[..n].iter().flat_map(|s| s.to_le_bytes()).collect();
                slot.send(Ok(RealtimeFrame::Binary(pcm.into())));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn late_ticks_recover_audio_without_replaying_idle_silence() {
        let mut mic = Capture::default();
        let start = Instant::now();
        let mut next = start;
        // A skipped tick every six frames used to overflow after six seconds.
        let mut output = 0;
        for i in 0..600 {
            mic.append(&[1; SAMPLES * 2]);
            if i % 6 == 4 {
                continue;
            }
            let (at, count) = mic.due(next, start + PERIOD * i);
            assert_eq!(at, next);
            for _ in 0..count {
                assert_eq!(mic.frame(), [257; SAMPLES]);
                output += 1;
                next += PERIOD;
            }
        }
        assert_eq!(output, 600);
        assert!(!mic.trimmed);
        let resumed = next + Duration::from_secs(30);
        assert_eq!(mic.due(next, resumed), (resumed, 1));
        mic.append(&[1; SAMPLES * 20]);
        assert_eq!(mic.due(next, resumed), (resumed - PERIOD * 9, BURST));
    }

    #[test]
    fn partial_taps_remain_contiguous_and_flush_at_end() {
        let mut mic = Capture::default();
        mic.append(&[1; 512 * 2]);
        assert_eq!(mic.frame(), [257; SAMPLES]);
        assert_eq!(mic.frame(), [0; SAMPLES]);
        mic.append(&[2; 512 * 2]);
        let data = mic.frame();
        assert_eq!(&data[..32], &[257; 32]);
        assert_eq!(&data[32..], &[514; SAMPLES - 32]);
        assert_eq!(mic.frame(), [0; SAMPLES]);
        assert_eq!(&mic.frame()[..64], &[514; 64]);
        assert!(mic.pcm.is_empty());
    }

    #[test]
    fn late_taps_only_replace_previously_padded_silence() {
        let mut mic = Capture::default();
        for _ in 0..15 {
            assert_eq!(mic.frame(), [0; SAMPLES]);
        }
        mic.append(&vec![0; 15 * SAMPLES * 2]);
        mic.append(&[2; SAMPLES * 2]);
        assert_eq!(mic.frame(), [0; SAMPLES]);
        assert_eq!(mic.frame(), [514; SAMPLES]);
        assert_eq!(mic.frame(), [0; SAMPLES]);
        mic.append(&[1; SAMPLES * 2]);
        mic.append(&[0; SAMPLES * 4]);
        assert_eq!(mic.frame(), [257; SAMPLES]);
        assert_eq!(mic.pcm.len(), 2 * SAMPLES);
    }

    #[test]
    fn sustained_overload_evicts_old_whole_packets_without_disconnect() {
        let mut mic = Capture::default();
        mic.append(&[1; SAMPLES * 2]);
        mic.append(&vec![2; RATE as usize * 2]);
        assert!(mic.trimmed);
        assert_eq!(mic.pcm.len(), RATE as usize);
        assert_eq!(mic.frame(), [514; SAMPLES]);
    }
}
