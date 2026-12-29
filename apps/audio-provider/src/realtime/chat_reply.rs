//! Use the existing bounded recording lane for a single HTTP Chat completion.
//! No tools, chat history or microphone are attached to this request.
use super::*;
use sdk::protocol::{ChatRequest, NativeExtension, ProtocolFamily, StreamEvent};
use sdk::providers::openai::chat_audio::{ChatAudioFormat, ChatAudioOutput};

struct ReplyFailure(Option<&'static str>);

impl From<()> for ReplyFailure {
    fn from(_: ()) -> Self {
        Self(None)
    }
}

impl From<sdk::protocol::LlmError> for ReplyFailure {
    fn from(error: sdk::protocol::LlmError) -> Self {
        Self(crate::account_failure_reason(error.kind()))
    }
}

pub(super) async fn start<F: Send + 'static>(
    host: &AudioProviderHost,
    mut request: AudioRequest,
    prepared: RealtimeAgentContext,
    owner: F,
) -> Result<(Arc<NativeRealtimeSession>, mpsc::Receiver<String>), Value> {
    bind_session(&mut request, &prepared)?;
    let profile = requested_audio_profile(&request)?;
    if profile != prepared.session_profile_name
        || request.cloud.binding != "explicit_profile"
        || request.voice.is_some()
    {
        return Err(failure("stale_session", "Chat recording profile changed"));
    }
    let model = request
        .cloud
        .model_id
        .clone()
        .ok_or_else(|| failure("invalid_request", "missing Chat model"))?;
    let mut selected = host.select_audio(&request).await?;
    let cancel = CancellationToken::new();
    let id = request.operation_id.clone();
    {
        let mut pending = host
            .pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if pending.contains_key(&id) {
            return Err(failure("busy", "recording already active"));
        }
        pending.insert(id.clone(), cancel.clone());
    }
    let registration = Registration {
        pending: host.pending.clone(),
        id: id.clone(),
        removed: AtomicBool::new(false),
    };
    let (input, mut rx) = mpsc::channel(INPUT_CAPACITY);
    let (tx, events) = mpsc::channel(EVENT_CAPACITY);
    let completion = Arc::new(Completion::default());
    let lane = Arc::new(NativeRealtimeSession {
        input,
        control: None,
        cancel: cancel.clone(),
        forward_cancel: cancel.clone(),
        input_format: RealtimeAudioFormat::Pcm16 {
            sample_rate_hz: 16000,
        },
        max_chunk_bytes: MAX_PCM_CHUNK_BYTES.min(request.max_payload_bytes),
        closing: AtomicBool::new(false),
        completion: completion.clone(),
    });
    let session = prepared.session_id;
    tokio::spawn(async move {
        let _guard = CompletionGuard(completion);
        let _owner = owner;
        let _registration = registration;
        let emit = |mut event: Value| {
            event["operationId"] = json!(id);
            event["sessionId"] = json!(session);
            tx.send(event.to_string())
        };
        let run = async {
            emit(json!({"type":"session_ready","isolated":true,"requestedProfileId":profile,"profileId":selected.route.profile_name,"accountScope":selected.route.account_scope,"model":model,
                "inputFormat":{"encoding":"pcm16","channels":1,"sampleRateHz":16000},"outputFormat":{"encoding":"pcm16","channels":1,"sampleRateHz":24000}})).await.map_err(|_|())?;
            let mut pcm = Vec::new();
            loop {
                match rx.recv().await {
                    Some(RealtimeAgentInput::Provider(RealtimeInput::Audio { data, .. }))
                        if pcm.len() + data.len() <= 640000.min(request.max_payload_bytes) =>
                    {
                        pcm.extend(data)
                    }
                    Some(RealtimeAgentInput::Provider(RealtimeInput::CommitAudio))
                        if !pcm.is_empty() =>
                    {
                        break
                    }
                    _ => return Err(ReplyFailure(None)),
                }
            }
            let req = build_request(&model, pcm, request.question.as_deref())?;
            let options = sdk::RequestOptions {
                protocol: Some(ProtocolFamily::OpenAiChat),
                credential: Some(selected.credential.service_token().ok_or(())?),
                ..Default::default()
            };
            let mut encoded = String::new();
            let limit = request.max_payload_bytes.min(8 * 1024 * 1024);
            let mut append = |part: &str| -> Result<(), ()> {
                if encoded.len() + part.len() > limit * 2 {
                    return Err(());
                }
                encoded.push_str(part);
                Ok(())
            };
            if model == "glm-4-voice" {
                // GLM documents message.audio.data as 44.1 kHz PCM16, not a WAV container.
                let result = selected
                    .client
                    .chat()
                    .complete_in(&selected.route.profile_name, &req, &options)
                    .await?;
                for block in result.message.content {
                    if let sdk::protocol::ContentBlock::ProviderContent { value, .. } = block {
                        if let Some(data) = value.string_at("/audio/data") {
                            append(&data)?;
                        }
                    }
                }
            } else {
                let mut stream = selected
                    .client
                    .chat()
                    .stream_in(&selected.route.profile_name, &req, &options)
                    .await?;
                let mut ended = false;
                while let Some(event) = stream.next().await {
                    match event? {
                        StreamEvent::ProviderContent { value, .. } => {
                            if let Some(data) = value.string_at("/audio/data") {
                                append(&data)?;
                            }
                        }
                        StreamEvent::End { .. } => ended = true,
                        _ => {}
                    }
                }
                if !ended {
                    return Err(ReplyFailure(None));
                }
            }
            let audio = decode_reply(&encoded, limit, model == "glm-4-voice")?;
            selected.account.succeeded().await;
            for chunk in audio.chunks(96000) {
                emit(json!({"type":"audio_delta","encoding":"pcm16","sampleRateHz":24000,"channels":1,"audioBase64":STANDARD.encode(chunk)})).await.map_err(|_|())?;
            }
            emit(json!({"type":"turn_completed"}))
                .await
                .map_err(|_| ())?;
            emit(json!({"type":"agent_turn_completed","turnId":id}))
                .await
                .map_err(|_| ())?;
            Ok(())
        };
        let result = tokio::select! {
            _ = cancel.cancelled() => return,
            _ = tx.closed() => return,
            result = tokio::time::timeout(Duration::from_millis(request.timeout_ms.min(120000)), run) => result,
        };
        let failure = match result {
            Ok(Ok(())) => {
                cancel.cancelled().await;
                return;
            }
            Ok(Err(ReplyFailure(Some(reason)))) => public_provider_error(Some(reason), ""),
            Ok(Err(ReplyFailure(None))) => {
                json!({"type":"error","message":"Chat audio reply failed"})
            }
            Err(_) => {
                json!({"type":"error","kind":"timeout","message":"Chat audio reply timed out"})
            }
        };
        tokio::select! {
            _ = cancel.cancelled() => {}
            _ = emit(failure) => {}
        }
    });
    Ok((lane, events))
}

fn build_request(model: &str, pcm: Vec<u8>, question: Option<&str>) -> Result<ChatRequest, ()> {
    let n = pcm.len() as u32;
    let mut wav = b"RIFF".to_vec();
    wav.extend((36 + n).to_le_bytes());
    wav.extend(b"WAVEfmt ");
    for v in [16u32, 65537, 16000, 32000, 1048578] {
        wav.extend(v.to_le_bytes());
    }
    wav.extend(b"data");
    wav.extend(n.to_le_bytes());
    wav.extend(pcm);
    let mut content = vec![json!({"type":"audio","format":"wav","data":STANDARD.encode(wav)})];
    if let Some(q) = question.filter(|q| !q.trim().is_empty()) {
        content.push(json!({"type":"text","text":q}));
    }
    let mut req: ChatRequest = serde_json::from_value(
        json!({"model":model,"max_tokens":2048,"messages":[{"role":"user","content":content}]}),
    )
    .map_err(|_| ())?;
    if model != "glm-4-voice" {
        let (voice, format) = if model.starts_with("qwen") {
            ("Tina", ChatAudioFormat::Wav)
        } else {
            ("alloy", ChatAudioFormat::Pcm16)
        };
        req.native_options.push(
            NativeExtension::from_typed(ChatAudioOutput {
                voice: voice.into(),
                format,
            })
            .map_err(|_| ())?,
        );
    }
    Ok(req)
}

// A stream can split a base64 quartet, or pad each individual delta.
fn decode_reply(encoded: &str, limit: usize, glm: bool) -> Result<Vec<u8>, ()> {
    let mut pcm = Vec::new();
    let mut tail = encoded;
    while !tail.is_empty() {
        let n = tail
            .find('=')
            .map_or(tail.len(), |i| (i + 1).div_ceil(4) * 4);
        let part = tail.get(..n).ok_or(())?;
        STANDARD.decode_vec(part, &mut pcm).map_err(|_| ())?;
        if pcm.len() > limit {
            return Err(());
        }
        tail = &tail[n..];
    }
    if pcm.len() < 2 || pcm.len() % 2 != 0 || pcm.starts_with(b"RIFF") {
        return Err(());
    }
    if glm {
        pcm = resample_glm(&pcm);
    }
    if pcm.is_empty() {
        return Err(());
    }
    Ok(pcm)
}

fn resample_glm(data: &[u8]) -> Vec<u8> {
    let sample = |i: usize| i16::from_le_bytes([data[i * 2], data[i * 2 + 1]]) as i32;
    (0..data.len() / 2 * 80 / 147)
        .flat_map(|i| {
            let index = i * 147 / 80;
            let rem = (i * 147 % 80) as i32;
            ((sample(index) * (80 - rem) + sample((index + 1).min(data.len() / 2 - 1)) * rem)
                .div_euclid(80) as i16)
                .to_le_bytes()
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn validates_pcm_and_handles_padded_deltas() {
        assert_eq!(
            decode_reply("AQI=AwQ=", 4, false).unwrap(),
            vec![1, 2, 3, 4]
        );
        assert_eq!(
            decode_reply("AQIDBA==", 4, false).unwrap(),
            vec![1, 2, 3, 4]
        );
        for bad in ["", "AA==", "AQIDBA==", "====", "RIFF?"] {
            assert!(decode_reply(bad, 2, false).is_err());
        }
    }

    #[test]
    fn uses_chat_options_without_importing_history() {
        for model in ["gpt-audio", "glm-4-voice", "qwen3.5-omni-plus"] {
            let req = build_request(model, vec![0; 640], Some("what?")).unwrap();
            assert_eq!(req.messages.len(), 1);
            assert_eq!(req.messages[0].content.len(), 2);
            assert_eq!(
                req.native_options.len(),
                usize::from(model != "glm-4-voice")
            );
        }
        assert_eq!(resample_glm(&vec![0; 882]).len(), 480);
    }
}
