//! Local endpoint detection for mono PCM16. All durations are independent of host packet size.
use std::collections::VecDeque;

#[derive(Debug, PartialEq)]
pub(crate) enum Action {
    Start,
    Audio(Vec<u8>),
    End,
}

#[derive(Default)]
pub(crate) struct Detector {
    pending: Vec<u8>,
    prefix: VecDeque<u8>,
    loud: usize,
    quiet: usize,
    active: usize,
    noise: f64,
}

impl Detector {
    pub(crate) fn push(&mut self, mut pcm: &[u8], rate: u32) -> Vec<Action> {
        let bytes = rate as usize / 25; // 20ms
        let mut actions = Vec::new();
        if !self.pending.is_empty() {
            // Finish the split frame in reusable storage. Whole frames below
            // borrow the input packet even when it contains many frames.
            let mut pending = std::mem::take(&mut self.pending);
            let take = (bytes - pending.len() % bytes).min(pcm.len());
            pending.extend_from_slice(&pcm[..take]);
            pcm = &pcm[take..];
            let whole = pending.len() / bytes * bytes;
            self.frames(&pending[..whole], bytes, &mut actions);
            pending.drain(..whole);
            self.pending = pending;
        }
        let whole = pcm.len() / bytes * bytes;
        self.frames(&pcm[..whole], bytes, &mut actions);
        self.pending.extend_from_slice(&pcm[whole..]);
        actions
    }

    fn frames(&mut self, pcm: &[u8], bytes: usize, actions: &mut Vec<Action>) {
        let mut start = None;
        for (i, frame) in pcm.chunks_exact(bytes).enumerate() {
            let power = frame
                .chunks_exact(2)
                .map(|s| f64::from(i16::from_le_bytes([s[0], s[1]])).powi(2))
                .sum::<f64>();
            let rms = (power * 2.0 / bytes as f64).sqrt();
            let speech = rms > (self.noise * 3.5).max(if self.active == 0 { 900.0 } else { 500.0 });
            if self.active == 0 {
                if !speech {
                    self.noise = self.noise * 0.97 + rms * 0.03;
                }
                // Keep the most recent 240 ms, reusing the ring across turns.
                let discard = self.prefix.len().saturating_sub(11 * bytes);
                self.prefix.drain(..discard);
                self.prefix.extend(frame);
                self.loud = if speech { self.loud + 1 } else { 0 };
                if self.loud < 4 {
                    continue;
                }
                actions.push(Action::Start);
                actions.push(Action::Audio(self.prefix.drain(..).collect()));
                self.active = 1;
                self.loud = 0;
            } else {
                self.active += 1;
                self.quiet = if speech { 0 } else { self.quiet + 1 };
                start.get_or_insert(i * bytes);
                if self.quiet >= 30 || self.active >= 975 {
                    Self::audio(actions, &pcm[start.take().unwrap()..(i + 1) * bytes]);
                    actions.push(Action::End);
                    self.active = 0;
                    self.quiet = 0;
                }
            }
        }
        if let Some(offset) = start {
            Self::audio(actions, &pcm[offset..]);
        }
    }

    // A single owned block per contiguous run is handed to the provider.
    fn audio(actions: &mut Vec<Action>, samples: &[u8]) {
        if let Some(Action::Audio(data)) = actions.last_mut() {
            data.extend_from_slice(samples);
        } else {
            actions.push(Action::Audio(samples.to_vec()));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_packets_preserve_pre_roll_audio_and_both_endpoints() {
        for rate in [16_000, 24_000] {
            let frame = |sample: i16| sample.to_le_bytes().repeat(rate / 50);
            let mut stream = Vec::new();
            let mut expected = Vec::new();
            for loud in [11, 978] {
                // Distinct low-level samples ensure the ring wraps in order.
                let lead: Vec<_> = (0..37).flat_map(frame).collect();
                let speech = frame(-3000).repeat(loud);
                let tail = frame(0).repeat(40);
                stream.extend_from_slice(&lead);
                stream.extend_from_slice(&speech);
                stream.extend_from_slice(&tail);
                let mut audio = lead[29 * (rate / 25)..].to_vec();
                audio.extend_from_slice(&speech);
                if loud == 11 {
                    audio.extend_from_slice(&tail[..30 * (rate / 25)]);
                }
                expected.extend([Action::Start, Action::Audio(audio), Action::End]);
            }
            for seed in [0u32, 17, 51] {
                let mut detector = Detector::default();
                let mut actions = Vec::new();
                let mut data = stream.as_slice();
                let mut state = seed;
                while !data.is_empty() {
                    state = state.wrapping_mul(1664525).wrapping_add(1013904223);
                    let size = if seed == 0 {
                        data.len()
                    } else {
                        1 + state as usize % 3011
                    };
                    let (packet, rest) = data.split_at(size.min(data.len()));
                    data = rest;
                    for action in detector.push(packet, rate as u32) {
                        match (actions.last_mut(), action) {
                            (Some(Action::Audio(previous)), Action::Audio(next)) => {
                                previous.extend(next)
                            }
                            (_, action) => actions.push(action),
                        }
                    }
                    assert!(detector.pending.len() < rate / 25);
                }
                assert_eq!(actions, expected);
            }
        }
    }

    #[test]
    fn complete_silent_packets_reuse_storage_after_warmup() {
        let mut detector = Detector::default();
        let packet = vec![0; 24_000 / 25 * 17];
        assert!(detector.push(&packet, 24_000).is_empty());
        let capacity = detector.prefix.capacity();
        for _ in 0..100 {
            assert!(detector.push(&packet, 24_000).is_empty());
            assert_eq!(detector.pending.capacity(), 0);
            assert_eq!(detector.prefix.capacity(), capacity);
            assert_eq!(detector.prefix.len(), 12 * 24_000 / 25);
        }
    }

    #[test]
    fn rejects_clicks_and_ends_once_per_utterance() {
        for rate in [16000, 24000] {
            let mut detector = Detector::default();
            let loud = 3000i16.to_le_bytes().repeat(rate / 50);
            let quiet = vec![0; rate / 25];
            assert!(detector.push(&loud, rate as u32).is_empty());
            assert!(detector.push(&quiet.repeat(40), rate as u32).is_empty());
            for _ in 0..2 {
                let actions: Vec<_> = loud
                    .repeat(6)
                    .chunks(318)
                    .flat_map(|c| detector.push(c, rate as u32))
                    .collect();
                assert_eq!(actions[0], Action::Start);
                assert_eq!(
                    detector
                        .push(&quiet.repeat(40), rate as u32)
                        .iter()
                        .filter(|a| **a == Action::End)
                        .count(),
                    1
                );
            }
        }
    }
}
