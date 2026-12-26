//! Real ICE/DTLS, ordered data channel, SRTP and Opus. No account or audio device.
use super::*;
use lingxi_webrtc_core::{MdnsMode, SessionConfig};
use tokio::time::{interval, timeout};

async fn local_session(answerer: bool) -> RtcSession {
    // The pinned runtime's public answerer accepts only its standard ordered
    // channel. Match that label on both sides and exercise the real Peer pump.
    RtcSession::with_config(SessionConfig {
        bind_addresses: vec!["127.0.0.1:0".into()],
        mdns: MdnsMode::Disabled,
        answerer,
        ..SessionConfig::default()
    })
    .await
    .unwrap()
}

fn loopback_sdp(sdp: &str) -> String {
    // The runtime also advertises TCP sockets on the host's other interfaces.
    let mut local = String::new();
    for line in sdp.lines() {
        if line.starts_with("a=candidate:") && line.split_whitespace().nth(4) != Some("127.0.0.1") {
            continue;
        }
        local.push_str(line);
        local.push_str("\r\n");
    }
    assert!(local.contains("a=candidate:"), "missing loopback candidate");
    local
}

fn voiced_frame(hz: f32) -> [i16; SAMPLES] {
    // Fixed vowel-like test signals with whole periods per 20 ms frame.
    std::array::from_fn(|i| {
        let phase = std::f32::consts::TAU * hz * i as f32 / RATE as f32;
        (8000.0 * phase.sin() + 2400.0 * (4.0 * phase).sin()) as i16
    })
}

#[tokio::test]
#[ignore = "requires local UDP sockets and real-time scheduling"]
async fn duplex_opus_survives_a_delayed_reader() {
    timeout(Duration::from_secs(30), async {
        let mut caller = Box::new(Peer(local_session(false).await));
        let mut remote = local_session(true).await;
        let offer = caller.offer().await.unwrap();
        let answer = remote.answer(loopback_sdp(&offer)).await.unwrap();
        let RealtimeConnection {
            mut outbound,
            mut inbound,
        } = caller.accept(loopback_sdp(&answer)).await.unwrap();
        remote.wait_ready().await.unwrap();
        remote.set_playback_suppressed(false).unwrap();

        let resume = tokio::sync::Notify::new();
        let microphone = async {
            let mut tick = interval(Duration::from_millis(20));
            let pcm: Vec<_> = voiced_frame(200.0)
                .into_iter()
                .flat_map(i16::to_le_bytes)
                .collect();
            let input = RealtimeFrame::binary(pcm);
            for _ in 0..80 {
                tick.tick().await;
                outbound.send(input.clone()).await.unwrap();
            }
        };
        let answer = async {
            let mut decoder = opus::Decoder::new(RATE, opus::Channels::Mono).unwrap();
            let mut encoder =
                opus::Encoder::new(RATE, opus::Channels::Mono, opus::Application::Voip).unwrap();
            let mut samples = [0i16; SAMPLES];
            let reply = voiced_frame(300.0);
            let mut tick = interval(Duration::from_millis(20));
            let (mut heard, mut sent) = (0, 0);
            while heard < 60 || sent < 100 {
                tick.tick().await;
                while let Some((_, packet)) = remote.take_opus().unwrap() {
                    let n = decoder.decode(&packet, &mut samples, false).unwrap();
                    assert_eq!(n, SAMPLES);
                    if samples.iter().any(|s| s.unsigned_abs() > 1000) {
                        heard += 1;
                    }
                }
                // Once the microphone is audible, the remote reply runs on its own clock.
                if heard > 0 && sent < 100 {
                    let packet = encoder.encode_vec(&reply, 1500).unwrap();
                    remote.send_opus(packet, Instant::now()).await.unwrap();
                    sent += 1;
                    if sent == 80 {
                        resume.notify_one();
                    }
                }
            }
        };
        let listen = async {
            for i in 0..90 {
                if i == 8 {
                    // Force backpressure beyond even the new 64-slot queue.
                    resume.notified().await;
                }
                let frame = inbound.next().await.expect("peer closed").unwrap();
                let RealtimeFrame::Binary(pcm) = frame else {
                    panic!("expected decoded reply audio")
                };
                assert_eq!(pcm.len(), 2 * SAMPLES);
                assert!(pcm.chunks_exact(2).any(|bytes| {
                    i16::from_le_bytes([bytes[0], bytes[1]]).unsigned_abs() > 1000
                }));
            }
        };
        timeout(Duration::from_secs(6), async {
            tokio::join!(microphone, answer, listen);
        })
        .await
        .expect("duplex voice stalled");
        outbound.close(RealtimeClose::normal("done")).await.unwrap();
        remote.close().await.unwrap();
    })
    .await
    .expect("loopback negotiation or teardown stalled");
}
