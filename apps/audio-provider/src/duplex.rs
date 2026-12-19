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
    prefix: VecDeque<Vec<u8>>,
    loud: usize,
    quiet: usize,
    active: usize,
    noise: f64,
}

impl Detector {
    pub(crate) fn push(&mut self, pcm: &[u8], rate: u32) -> Vec<Action> {
        let bytes = rate as usize / 25; // 20ms
        let mut actions = Vec::new();
        self.pending.extend_from_slice(pcm);
        let whole = self.pending.len() / bytes * bytes;
        let samples: Vec<_> = self.pending.drain(..whole).collect();
        for frame in samples.chunks_exact(bytes) {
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
                self.prefix.push_back(frame.to_vec());
                if self.prefix.len() > 12 {
                    self.prefix.pop_front();
                }
                self.loud = if speech { self.loud + 1 } else { 0 };
                if self.loud < 4 {
                    continue;
                }
                actions.push(Action::Start);
                actions.push(Action::Audio(self.prefix.drain(..).flatten().collect()));
                self.active = 1;
                self.loud = 0;
            } else {
                self.active += 1;
                self.quiet = if speech { 0 } else { self.quiet + 1 };
                if let Some(Action::Audio(data)) = actions.last_mut() {
                    data.extend_from_slice(frame);
                } else {
                    actions.push(Action::Audio(frame.to_vec()));
                }
                if self.quiet >= 30 || self.active >= 975 {
                    actions.push(Action::End);
                    self.active = 0;
                    self.quiet = 0;
                }
            }
        }
        actions
    }
}

#[cfg(test)]
mod tests {
    use super::*;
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
