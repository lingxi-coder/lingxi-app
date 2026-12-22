// Speech detection uses a fixed frame size, independent of render quantum.
class DirectVoiceProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.offset = 0;
    this.frame = new Int16Array(320);
    this.port.onmessage = ({data}) => {
      this.muted = data.muted;
      this.epoch = data.epoch;
      this.offset = 0;
      this.frame.fill(0);
    };
  }
  process(inputs) {
    const channel = inputs[0]?.[0];
    if (this.muted || !channel) return true;
    for (let i = 0; i < channel.length; i++) {
      this.frame[this.offset++] = Math.round(Math.max(-1, Math.min(1, channel[i])) * 32767);
      if (this.offset === 320) {
        this.port.postMessage({ samples: this.frame, epoch: this.epoch || 0 }, [this.frame.buffer]);
        this.frame = new Int16Array(320);
        this.offset = 0;
      }
    }
    return true;
  }
}
registerProcessor('lingxi-direct-voice', DirectVoiceProcessor);
