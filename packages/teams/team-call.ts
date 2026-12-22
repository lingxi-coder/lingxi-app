import type { VoiceResponse } from './index';
import { openCallMicrophone, CaptureCleanupRequired } from './call-microphone';
import type { CallMicrophone } from './direct-voice';

export type TeamSocket = Pick<
  WebSocket,
  'send' | 'close' | 'readyState' | 'binaryType' | 'bufferedAmount' | 'onclose' | 'onopen' | 'onerror' | 'onmessage'
>;
export interface RoomState {
  members: Array<{ name: string; me: boolean; muted: boolean }>;
  bots: Array<{
    id: string;
    name: string;
    invite: boolean;
    rawAvailable: boolean;
    speaking: boolean;
    consent?: {
      version: number;
      listening: boolean;
      raw: boolean;
      agreed: number;
      total: number;
      mine: boolean;
      rawAgreed: number;
      rawMine: boolean;
      canRemove: boolean;
    };
  }>;
}
export type CallView = {
  phase: 'connecting' | 'take' | 'waiting' | 'listening' | 'muted' | 'stopping' | 'unconfirmed' | 'ended';
  state?: RoomState;
  offer?: { request: string; platform: string };
  denied?: boolean;
  localClosed?: boolean;
};

/** Team transport receives an opaque, single-use ticket only after explicit
 * join. No account token is sent to the media service. */
export class TeamCall {
  private view: CallView = { phase: 'connecting' };
  private socket?: TeamSocket;
  private mic?: CallMicrophone;
  private speaker?: AudioContext;
  private opening?: Promise<void>;
  private stopping = false;
  private admitted = false;
  private initialMute = false;
  private connect?: () => TeamSocket;
  private recovery?: { proof: string };
  private retrySocket?: TeamSocket;
  private asked = false;
  private closed = false;
  private confirmed = false;
  private until = 0;
  private readonly nodes = new Set<AudioBufferSourceNode>();
  private readonly signal = new AbortController();
  private timer?: ReturnType<typeof setInterval>;
  private deadline?: ReturnType<typeof setTimeout>;
  private ack = 0;
  constructor(
    private readonly render: (state: CallView) => void,
    private readonly desktop?: (handle: string) => TeamSocket,
  ) {}
  private patch(value: Partial<CallView>) {
    this.view = { ...this.view, ...value };
    this.render(this.view);
  }
  private cut() {
    for (const node of this.nodes) {
      node.onended = null;
      try {
        node.stop();
      } catch {
        /* drained */
      }
      node.disconnect();
    }
    this.nodes.clear();
    this.until = 0;
  }
  private audio(bytes: ArrayBuffer) {
    const speaker = this.speaker;
    if (!speaker || this.stopping || !this.mic || (!this.mic.duplex && this.view.phase === 'listening')) return;
    if (bytes.byteLength !== 1920 || this.until - speaker.currentTime > 1) throw Error('Audio backlog');
    const pcm = new Int16Array(bytes);
    const buffer = speaker.createBuffer(1, pcm.length, 48000);
    const samples = buffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i]! / 32768;
    pcm.fill(0);
    const node = speaker.createBufferSource();
    node.buffer = buffer;
    node.connect(speaker.destination);
    this.nodes.add(node);
    node.onended = () => {
      node.disconnect();
      this.nodes.delete(node);
    };
    this.until = Math.max(speaker.currentTime, this.until);
    node.start(this.until);
    this.until += buffer.duration;
  }
  control(body: Record<string, unknown>) {
    if (this.socket?.readyState !== WebSocket.OPEN || this.stopping) return;
    this.socket.send(JSON.stringify(body));
  }
  mute(muted: boolean) {
    if (this.stopping || !this.mic) return;
    if (!muted && !this.mic.duplex) this.cut();
    this.mic.mute(muted);
    this.control({ action: 'mute', muted });
    this.patch({ phase: muted ? 'muted' : 'listening' });
  }
  async start(ticket: () => Promise<VoiceResponse>) {
    this.patch({ phase: 'connecting' });
    this.deadline = setTimeout(() => this.stop(true), 24000);
    try {
      this.speaker = new AudioContext();
      await this.speaker.resume();
      if (this.stopping) return;
      const result = await ticket();
      if (this.stopping) return;
      if (!('ticket' in result)) throw Error('No room');
      const address = new URL(result.url);
      if (address.protocol !== 'wss:' || address.username || address.password || address.search || address.hash)
        throw Error('Invalid room address');
      this.connect = () => (this.desktop ? this.desktop(result.ticket) : new WebSocket(result.url));
      const socket = (this.socket = this.connect());
      socket.binaryType = 'arraybuffer';
      socket.onopen = () =>
        this.control({ action: 'join', ticket: result.ticket, platform: this.desktop ? 'Desktop' : 'Web' });
      socket.onmessage = ({ data }) => {
        try {
          if (data instanceof ArrayBuffer) this.audio(data);
          else this.receive(JSON.parse(data));
        } catch {
          this.stop(true);
        }
      };
      socket.onclose = () => {
        if (this.confirmed) return;
        if (!this.stopping) this.stop(true);
        else if (this.closed && !this.retrySocket) this.receipt();
      };
      socket.onerror = () => this.stop(true);
    } catch {
      this.stop(true);
    }
  }
  private receive(
    data: RoomState & { type: string; proof?: string; request?: string; platform?: string; muted?: boolean },
  ) {
    if (data.type === 'ended' && this.stopping && this.closed) {
      clearTimeout(this.deadline);
      this.confirmed = true;
      this.recovery = undefined;
      this.patch({ phase: 'ended' });
      this.socket?.close();
      this.retrySocket?.close();
      return;
    }
    if (data.type === 'stopping') {
      this.asked = true;
      if (!this.stopping) this.stop();
      this.receipt();
      return;
    }
    if (data.type === 'unconfirmed' && this.stopping) {
      this.patch({ phase: 'unconfirmed', localClosed: this.closed });
      return;
    }
    if (this.stopping) return;
    if (data.type === 'occupied' && !this.admitted) {
      this.patch({ phase: 'take' });
      return;
    }
    if (data.type === 'waiting' && !this.admitted) {
      clearTimeout(this.deadline);
      this.deadline = setTimeout(() => this.stop(true), 24000);
      this.patch({ phase: 'waiting' });
      return;
    }
    if (data.type === 'offer' && data.request && data.platform) {
      this.patch({ offer: { request: data.request, platform: data.platform } });
      return;
    }
    if (data.type === 'withdrawn') {
      this.patch({ offer: undefined });
      return;
    }
    if (data.type === 'denied') {
      this.patch({ denied: true });
      return;
    }
    if (data.type === 'state') {
      this.patch({ state: data, denied: false });
      return;
    }
    if (data.type === 'alive') {
      this.ack = performance.now();
      return;
    }
    if (data.type === 'cut') {
      this.cut();
      return;
    }
    if (data.type === 'ready' && !this.admitted) {
      if (!this.connect || typeof data.proof !== 'string' || data.proof.length !== 36)
        throw Error('Missing release proof');
      this.recovery = { proof: data.proof };
      this.admitted = true;
      this.initialMute = data.muted === true;
      this.patch({ phase: 'connecting' });
      this.control({ action: 'activate' });
      return;
    }
    if (data.type !== 'active' || !this.admitted || this.opening) return;
    clearTimeout(this.deadline);
    this.ack = performance.now();
    this.timer = setInterval(() => {
      if (performance.now() - this.ack > 12000) this.stop(true);
      else this.control({ action: 'beat' });
    }, 4000);
    this.opening = openCallMicrophone(
      this.signal.signal,
      (frame) => {
        const socket = this.socket;
        if (this.view.phase !== 'listening' || this.stopping || socket?.readyState !== WebSocket.OPEN) return;
        if (socket.bufferedAmount > 32000) {
          this.stop(true);
          return;
        }
        socket.send(frame.slice().buffer);
      },
      () => this.stop(true),
    )
      .then((mic) => {
        this.mic = mic;
        if (!this.stopping) {
          // Without verified echo cancellation start muted, and require a
          // deliberate unmute. Incoming sound is suppressed while transmitting.
          if (!mic.duplex || this.initialMute) this.mute(true);
          else this.patch({ phase: 'listening' });
        }
      })
      .catch((error) => {
        if (error instanceof CaptureCleanupRequired) this.mic = error.capture;
        if (!this.stopping) this.stop(true);
      });
  }
  private receipt() {
    if (!this.closed || this.confirmed) return;
    const closed = { captureClosed: true, playbackClosed: true };
    if (this.asked && this.socket?.readyState === WebSocket.OPEN) {
      try {
        this.socket.send(JSON.stringify({ action: 'released', ...closed }));
      } catch {
        // The normal channel failed in the middle of shutdown. Its close
        // callback can still return the one-way receipt on a new channel.
        this.socket.close();
      }
    } else if (this.socket?.readyState === WebSocket.CLOSED && this.recovery && this.connect) {
      const { proof } = this.recovery;
      this.retrySocket?.close();
      let socket: TeamSocket;
      try {
        socket = this.retrySocket = this.connect();
      } catch {
        this.patch({ phase: 'unconfirmed', localClosed: true });
        return;
      }
      socket.onopen = () => {
        try {
          socket.send(JSON.stringify({ action: 'finish', proof, ...closed }));
        } catch {
          socket.close();
        }
      };
      socket.onmessage = (event) => {
        try {
          const reply = JSON.parse(event.data);
          if (reply.type === 'ended') this.receive(reply);
        } catch {
          /* no server acknowledgement */
        }
        socket.close();
      };
      socket.onclose = () => {
        if (this.retrySocket === socket && !this.confirmed) this.patch({ phase: 'unconfirmed', localClosed: true });
      };
    }
  }
  stop(denied = false) {
    if (this.confirmed || (this.stopping && this.view.phase !== 'unconfirmed')) return;
    clearInterval(this.timer);
    clearTimeout(this.deadline);
    this.stopping = true;
    this.patch({ phase: 'stopping', denied, state: undefined });
    this.signal.abort();
    this.cut();
    if (!this.asked && this.socket?.readyState === WebSocket.OPEN) {
      try {
        this.socket.send(JSON.stringify({ action: 'stop' }));
      } catch {
        this.socket.close();
      }
    }
    this.deadline = setTimeout(() => {
      if (!this.confirmed) {
        this.retrySocket?.close();
        this.patch({ phase: 'unconfirmed', localClosed: this.closed });
      }
    }, 6500);
    void (async () => {
      await this.opening;
      await Promise.all([this.mic?.close(), this.speaker?.state === 'closed' ? undefined : this.speaker?.close()]);
      if (this.speaker && this.speaker.state !== 'closed') throw Error('Speaker still active');
      this.mic = undefined;
      this.closed = true;
      if (this.view.phase === 'unconfirmed') this.patch({ localClosed: true });
      if (!this.admitted && !this.asked) {
        clearTimeout(this.deadline);
        this.confirmed = true;
        this.socket?.close();
        this.patch({ phase: 'ended' });
      } else this.receipt();
    })().catch(() => this.patch({ phase: 'unconfirmed' }));
  }
}
