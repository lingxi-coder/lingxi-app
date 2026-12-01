class TeamVoiceProcessor extends AudioWorkletProcessor {
  constructor({ processorOptions: { maxFrames } }) {
    super();
    this.samples = new Float32Array(maxFrames);
    this.frames = 0;
    this.port.onmessage = ({ data }) => { if (data === 'stop') this.finish(); };
  }

  finish() {
    if (!this.samples) return;
    const result = this.samples.subarray(0, this.frames);
    this.samples = null;
    this.port.postMessage(result, [result.buffer]);
  }

  process(inputs) {
    if (!this.samples) return false;
    const channels = inputs[0];
    if (!channels?.length) return true;
    const count = Math.min(channels[0].length, this.samples.length - this.frames);
    if (channels.length === 1) {
      const channel = channels[0];
      this.samples.set(count === channel.length ? channel : channel.subarray(0, count), this.frames);
    } else {
      for (let i = 0; i < count; i++) {
        let sum = 0;
        for (const channel of channels) sum += channel[i];
        this.samples[this.frames + i] = sum / channels.length;
      }
    }
    this.frames += count;
    if (this.frames === this.samples.length) this.finish();
    return this.samples !== null;
  }
}
registerProcessor('lingxi-team-voice', TeamVoiceProcessor);
