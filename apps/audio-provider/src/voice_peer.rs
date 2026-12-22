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
use tokio::{sync::mpsc, time::MissedTickBehavior};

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
        let (tx, rx) = mpsc::channel(16);
        let (output, input) = mpsc::channel(32);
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

async fn pump(
    peer: &mut RtcSession,
    mut input: mpsc::Receiver<Bytes>,
    output: &mpsc::Sender<Result<RealtimeFrame, RealtimeError>>,
) -> Result<(), RealtimeError> {
    let mut encoder =
        opus::Encoder::new(RATE, opus::Channels::Mono, opus::Application::Voip).map_err(failed)?;
    let mut decoder = opus::Decoder::new(RATE, opus::Channels::Mono).map_err(failed)?;
    let mut pending = VecDeque::<i16>::new();
    let mut clock = tokio::time::interval(Duration::from_millis(20));
    clock.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut last: Option<u16> = None;
    let mut samples = [0i16; SAMPLES * 6];
    loop {
        tokio::select! {
            _=output.closed()=>return Ok(()),
            packet=input.recv()=>{
                let Some(bytes)=packet else{return Ok(())};
                if pending.len()+bytes.len()/2>RATE as usize{return Err(failed(()))}
                pending.extend(bytes.chunks_exact(2).map(|p|i16::from_le_bytes([p[0],p[1]])));
            }
            _=clock.tick()=>{
                if !peer.is_ready() || peer.receive_overflowed(){return Err(failed(()))}
                // Session events and transcripts arrive on oai-events. Leave JSON
                // interpretation to the SDK and never execute peer commands.
                while let Some(event)=peer.try_receive(){
                    if !event.is_string || event.data.is_empty() || event.data.len()>64*1024 {
                        return Err(failed(()));
                    }
                    output.try_send(Ok(RealtimeFrame::Text(event.data.freeze()))).map_err(failed)?;
                }
                let mut frame=[0i16;SAMPLES];
                let len=pending.len().min(SAMPLES);
                for (out,sample) in frame.iter_mut().zip(pending.drain(..len)){*out=sample}
                let opus=encoder.encode_vec(&frame,1500).map_err(failed)?;
                peer.send_opus(opus,Instant::now()).await.map_err(failed)?;
                while let Some((seq,packet))=peer.take_opus().map_err(failed)?{
                    if last.is_some_and(|prev|seq==prev||seq.wrapping_sub(prev)>0x7fff){continue}
                    last=Some(seq);
                    let n=decoder.decode(&packet,&mut samples,false).map_err(failed)?;
                    if n==0 {continue}
                    let pcm:Vec<u8>=samples[..n].iter().flat_map(|s|s.to_le_bytes()).collect();
                    output.try_send(Ok(RealtimeFrame::Binary(pcm.into()))).map_err(failed)?;
                }
            }
        }
    }
}
