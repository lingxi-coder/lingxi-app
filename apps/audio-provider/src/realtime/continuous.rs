//! The provider owns the timeline. Preserve quiet microphone frames even while
//! the speaker is active. No local utterance detector or manual response.create.
use super::*;
use orchestrator::{OrchestratorError, RealtimeAgentEnd as End};

pub(super) const INPUT_CONGESTED: &str = "continuous voice input queue remained full";

fn failure() -> OrchestratorError {
    OrchestratorError::Internal("continuous voice connection failed".into())
}

pub(super) async fn run(mut run: IsolatedRun, model: &str) -> Result<End, OrchestratorError> {
    let gemini = model == "gemini-live-duplex-1";
    let codex = model == sdk::providers::openai::codex_voice::MODEL;
    let grok = model.starts_with("grok-voice-");
    let input_rate = if gemini { 16000 } else { 24000 };
    let mut ready = false;
    let mut response_id = None;
    let mut transcript_seen = [false; 2];
    let mut pending: Option<(RealtimeInput, tokio::time::Instant)> = None;
    let retry = tokio::time::sleep(Duration::ZERO);
    tokio::pin!(retry);
    let deadline = tokio::time::sleep(Duration::from_secs(1800));
    tokio::pin!(deadline);
    let silence = tokio::time::sleep(Duration::from_millis(200));
    tokio::pin!(silence);
    loop {
        let event = tokio::select! {
            _=run.cancel.cancelled()=>{
                if ready && !grok && !codex{
                    let _=run.control.send(RealtimeInput::FinishSession);
                    // Bound graceful finalization; the outer owner always aborts on timeout.
                    let _=tokio::time::timeout(Duration::from_millis(300),async{
                        while let Some(event)=run.events.next().await{
                            if matches!(event,RealtimeEvent::Closed{..}){break}
                        }
                    }).await;
                }
                return Ok(End::Cancelled)
            },
            _=run.output.closed()=>return Ok(End::Closed),
            _=&mut deadline=>return Ok(End::Deadline),
            _=&mut silence, if ready && gemini=>{
                run.control.send(RealtimeInput::Audio{data:Bytes::from(vec![0;6400]),format:RealtimeAudioFormat::Pcm16{sample_rate_hz:16000}}).map_err(|_|failure())?;
                silence.as_mut().reset(tokio::time::Instant::now()+Duration::from_millis(200));
                continue
            }
            // A full send queue did not accept the frame. Retry only that
            // frame in order, while still draining replies and observing stop.
            _=&mut retry, if pending.is_some()=>{
                if let Some((input, since)) = pending.take() {
                    pending = send_codex(&run.control, input, since)?;
                    retry.as_mut().reset(tokio::time::Instant::now() + Duration::from_millis(5));
                }
                continue
            }
            input=run.inputs.recv(), if ready && pending.is_none()=>{
                match input{
                    None=>return Ok(End::Closed),
                    Some(RealtimeAgentInput::PlaybackCompleted{..})=>continue,
                    Some(RealtimeAgentInput::Provider(RealtimeInput::Audio{data,format:RealtimeAudioFormat::Pcm16{sample_rate_hz}})) if sample_rate_hz==input_rate=>{
                        silence.as_mut().reset(tokio::time::Instant::now()+Duration::from_millis(200));
                        let audio = RealtimeInput::Audio{data,format:RealtimeAudioFormat::Pcm16{sample_rate_hz}};
                        if codex {
                            pending = send_codex(&run.control, audio, tokio::time::Instant::now())?;
                            if pending.is_some() {
                                retry.as_mut().reset(tokio::time::Instant::now() + Duration::from_millis(5));
                            }
                        } else {
                            run.control.send(audio).map_err(|_|failure())?;
                        }
                        continue
                    }
                    _=>return Err(failure()),
                }
            }
            provider=run.events.next()=>provider.ok_or_else(failure)?
        };
        if codex {
            // Only fixed stage names. No transcript, SDK errors, peer IDs or SDP.
            match &event {
                RealtimeEvent::Transcript {
                    direction, text, ..
                } if !text.is_empty() => {
                    let output = *direction == RealtimeTranscriptDirection::Output;
                    if !std::mem::replace(&mut transcript_seen[usize::from(output)], true) {
                        let stage = if output {
                            "output_transcript"
                        } else {
                            "input_transcript"
                        };
                        tracing::info!("codex_voice {stage}");
                    }
                }
                RealtimeEvent::ConnectionInterrupted { .. } => {
                    tracing::warn!("codex_voice transport_interrupted")
                }
                RealtimeEvent::ProviderError { .. } => {
                    tracing::warn!("codex_voice provider_event_error")
                }
                RealtimeEvent::ToolCall { .. } => tracing::warn!("codex_voice unexpected_tool"),
                _ => {}
            }
        }
        if !accepts_response(&mut response_id, &event) {
            continue;
        }
        let event = match run.checked_event(event, std::iter::empty(), false).await? {
            RealtimeEvent::SessionReady if ready => continue,
            RealtimeEvent::SessionReady => {
                ready = true;
                silence
                    .as_mut()
                    .reset(tokio::time::Instant::now() + Duration::from_millis(200));
                RealtimeEvent::SessionReady
            }
            RealtimeEvent::Closed { .. } => return Ok(End::Closed),
            RealtimeEvent::ConnectionInterrupted { .. }
            | RealtimeEvent::ProviderError { .. }
            | RealtimeEvent::ToolCall { .. } => return Err(failure()),
            RealtimeEvent::ProviderEvent { .. } | RealtimeEvent::ToolCancelled { .. } => continue,
            RealtimeEvent::UserSpeechStarted if grok => RealtimeEvent::Interrupted,
            RealtimeEvent::TurnCompleted {
                status: Some(ref s),
                ..
            } if s == "cancelled" => RealtimeEvent::Interrupted,
            RealtimeEvent::TurnCompleted {
                status: Some(ref s),
                ..
            } if !matches!(s.as_str(), "completed" | "succeeded" | "success") => {
                return Err(failure())
            }
            _ if !ready => return Err(failure()),
            event => event,
        };
        tokio::select! {
            _=run.cancel.cancelled()=>return Ok(End::Cancelled),
            _=&mut deadline=>return Ok(End::Deadline),
            sent=run.output.send(RealtimeAgentOutput::Provider(event))=>if sent.is_err(){return Ok(End::Closed)}
        }
    }
}

fn send_codex(
    control: &RealtimeControl,
    audio: RealtimeInput,
    since: tokio::time::Instant,
) -> Result<Option<(RealtimeInput, tokio::time::Instant)>, OrchestratorError> {
    match control.send(audio.clone()) {
        Ok(()) => Ok(None),
        Err(RealtimeError::QueueFull) if since.elapsed() < Duration::from_millis(200) => {
            Ok(Some((audio, since)))
        }
        Err(RealtimeError::QueueFull) => {
            tracing::warn!("codex_voice input_congested");
            Err(OrchestratorError::Internal(INPUT_CONGESTED.into()))
        }
        Err(_) => {
            tracing::warn!("codex_voice input_rejected");
            Err(failure())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::{channel::mpsc as wire, StreamExt};
    use sdk::protocol::{Region, Secret};
    struct Duplex(mpsc::Sender<Value>);
    struct Sink(
        mpsc::Sender<Value>,
        wire::UnboundedSender<Result<RealtimeFrame, RealtimeError>>,
    );
    #[async_trait::async_trait]
    impl RealtimeTransport for Duplex {
        async fn connect(
            &self,
            _: RealtimeConnectRequest,
        ) -> Result<RealtimeConnection, RealtimeError> {
            let (tx, rx) = wire::unbounded();
            Ok(RealtimeConnection {
                outbound: Box::new(Sink(self.0.clone(), tx)),
                inbound: rx.boxed(),
            })
        }
    }
    #[async_trait::async_trait]
    impl RealtimeSink for Sink {
        fn abort(&mut self) {}
        async fn close(&mut self, _: RealtimeClose) -> Result<(), RealtimeError> {
            Ok(())
        }
        async fn ping(&mut self, _: Bytes) -> Result<(), RealtimeError> {
            Ok(())
        }
        async fn send(&mut self, frame: RealtimeFrame) -> Result<(), RealtimeError> {
            let RealtimeFrame::Text(data) = frame else {
                panic!()
            };
            let body: Value = serde_json::from_slice(&data).unwrap();
            let reply = match body["event_type"].as_str() {
                Some("interaction.create") => {
                    json!({"event_type":"interaction.created","interaction_id":"test"})
                }
                Some("input.audio.append") => {
                    json!({"event_type":"output.audio.append","data":"AQI="})
                }
                Some("interaction.complete") => {
                    json!({"event_type":"interaction.status_update","status":"completed"})
                }
                _ => panic!("unexpected manual turn command"),
            };
            self.0.send(body).await.unwrap();
            self.1
                .unbounded_send(Ok(RealtimeFrame::text(reply.to_string())))
                .unwrap();
            Ok(())
        }
    }
    async fn mock_continuous(
        write: mpsc::Sender<Value>,
        limits: RealtimeLimits,
    ) -> ConnectedAudioConversation {
        let profile = sdk::presets::builtin()
            .unwrap()
            .into_iter()
            .find(|p| p.profile_name == "gemini")
            .unwrap();
        let snapshot = sdk::LlmClientBuilder::new(&[profile])
            .unwrap()
            .with_region(Region::International)
            .build()
            .unwrap()
            .snapshot();
        connect_isolated_audio(
            &snapshot,
            &sdk::audio::AudioRoute::new("gemini", "scope"),
            AudioRealtimeConfig {
                model: Some("gemini-live-duplex-1".into()),
                ..Default::default()
            },
            Secret::new("fake".into()),
            Arc::new(Duplex(write)),
            limits,
        )
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn full_sdk_queue_retries_only_rejected_audio_in_order() {
        // Use the real SDK queue and a looped back provider. Delay starting
        // its driver until one more audio command than the limit has arrived.
        let (write, mut sent) = mpsc::channel(16);
        let c = mock_continuous(
            write,
            RealtimeLimits {
                outbound_capacity: 1,
                ..Default::default()
            },
        )
        .await;
        let chunk = |n| RealtimeInput::Audio {
            data: Bytes::from(vec![n, 0]),
            format: c.input_format.clone(),
        };
        let now = tokio::time::Instant::now();
        assert!(send_codex(&c.control, chunk(1), now).unwrap().is_none());
        let (pending, since) = send_codex(&c.control, chunk(2), now).unwrap().unwrap();
        assert!(send_codex(&c.control, chunk(3), now - Duration::from_secs(1)).is_err());
        let driver = tokio::spawn(c.driver.run());
        tokio::time::timeout(Duration::from_secs(5), async {
            assert_eq!(
                sent.recv().await.unwrap()["event_type"],
                "interaction.create"
            );
            assert_eq!(sent.recv().await.unwrap()["data"], "AQA=");
            assert!(send_codex(&c.control, pending, since).unwrap().is_none());
            assert_eq!(sent.recv().await.unwrap()["data"], "AgA=");
            assert!(sent.try_recv().is_err());
            c.control
                .abort(RealtimeClose::normal("done"))
                .await
                .unwrap();
            driver.await.unwrap().unwrap();
        })
        .await
        .unwrap();
    }
    #[tokio::test]
    async fn gemini_preserves_quiet_audio_during_playback_and_completes_on_cancel() {
        tokio::time::timeout(Duration::from_secs(5), async {
            let (write, mut sent) = mpsc::channel(16);
            let c = mock_continuous(write, RealtimeLimits::default()).await;
            let (tx, inputs) = mpsc::channel(8);
            let (output, mut rx) = mpsc::channel(8);
            let cancel = CancellationToken::new();
            let run = IsolatedRun {
                control: c.control.clone(),
                events: c.events,
                inputs,
                output,
                cancel: cancel.clone(),
            };
            let driver = tokio::spawn(c.driver.run());
            let task = tokio::spawn(async move { super::run(run, &c.model).await });
            assert_eq!(
                sent.recv().await.unwrap()["event_type"],
                "interaction.create"
            );
            assert!(matches!(
                rx.recv().await,
                Some(RealtimeAgentOutput::Provider(RealtimeEvent::SessionReady))
            ));
            // The provider requires an unbroken timeline. Test both generated silence
            // and quiet input while the first audio reply has not drained.
            let silence = sent.recv().await.unwrap();
            assert_eq!(
                STANDARD.decode(silence["data"].as_str().unwrap()).unwrap(),
                vec![0u8; 6400]
            );
            assert!(matches!(
                rx.recv().await,
                Some(RealtimeAgentOutput::Provider(
                    RealtimeEvent::AudioDelta { .. }
                ))
            ));
            tx.send(RealtimeAgentInput::Provider(RealtimeInput::Audio {
                data: Bytes::from_static(&[1, 0]),
                format: c.input_format,
            }))
            .await
            .unwrap();
            assert_eq!(sent.recv().await.unwrap()["data"], "AQA=");
            assert!(matches!(
                rx.recv().await,
                Some(RealtimeAgentOutput::Provider(
                    RealtimeEvent::AudioDelta { .. }
                ))
            ));
            cancel.cancel();
            assert!(matches!(task.await.unwrap(), Ok(End::Cancelled)));
            assert_eq!(
                sent.recv().await.unwrap()["event_type"],
                "interaction.complete"
            );
            c.control
                .abort(RealtimeClose::normal("done"))
                .await
                .unwrap();
            driver.await.unwrap().unwrap();
        })
        .await
        .unwrap()
    }
}
