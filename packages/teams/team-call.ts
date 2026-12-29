import type { VoiceResponse } from './index';
import { AudioPresets, ParticipantEvent, Room, RoomEvent, Track, ConnectionState, type RemoteTrack } from 'livekit-client';

export type TeamSocket = Pick<
  WebSocket,
  'send' | 'close' | 'readyState' | 'onclose' | 'onopen' | 'onerror' | 'onmessage'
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
  private room?: Room;
  private enabled = false;
  private admittedSid?: string;
  private inputReady = false;
  private inputStarted = false;
  private releasing = false;
  private muted = false;
  private readonly outputs = new Map<RemoteTrack, HTMLMediaElement>();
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
  private detach(track: RemoteTrack) {
    const element = this.outputs.get(track);
    if (!element) return;
    element.pause();
    track.detach(element);
    element.remove();
    this.outputs.delete(track);
  }
  private async connectAudio(livekit: { url: string; token: string }) {
    const url = new URL(livekit.url);
    if (
      url.protocol !== 'wss:' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/' ||
      !livekit.token
    )
      throw Error('Invalid media service');
    const room = (this.room = new Room({
      publishDefaults: { audioPreset: AudioPresets.speech },
      audioCaptureDefaults: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    }));
    room.localParticipant.on(ParticipantEvent.ParticipantPermissionsChanged, () => this.startInputIfReady(room));
    room.on(RoomEvent.Disconnected, () => {
      if (!this.stopping) this.stop(true);
    });
    room.on(RoomEvent.Reconnecting, () => {
      if (!this.stopping) this.patch({ phase: 'connecting' });
    });
    room.on(RoomEvent.Reconnected, () => {
      if (this.stopping) return;
      if (!this.admittedSid || room.localParticipant.sid !== this.admittedSid) return this.stop(true);
      // A reconnect can replace permissions without a separate change event.
      if (this.inputStarted && !this.hasMediaGrant(room)) return this.stop(true);
      if (this.enabled && this.inputReady) {
        clearTimeout(this.deadline);
        this.patch({ phase: this.muted ? 'muted' : 'listening' });
      }
    });
    room.on(RoomEvent.TrackSubscribed, (track) => {
      if (this.stopping || track.kind !== Track.Kind.Audio || this.outputs.has(track)) return;
      const element = track.attach();
      this.outputs.set(track, element);
      void element.play().catch(() => {
        if (!this.stopping && this.outputs.has(track)) this.stop(true);
      });
    });
    room.on(RoomEvent.TrackUnsubscribed, (track) => this.detach(track));
    await room.connect(url.origin, livekit.token, { autoSubscribe: true });
    if (this.stopping) return;
    const sid = room.localParticipant.sid;
    if (!sid) throw Error('No LiveKit participant');
    this.admittedSid = sid;
    this.control({ action: 'joined', sid });
  }
  control(body: Record<string, unknown>) {
    if (this.socket?.readyState !== WebSocket.OPEN || this.stopping) return;
    this.socket.send(JSON.stringify(body));
  }
  private hasMediaGrant(room: Room) {
    const grant = room.localParticipant.permissions;
    return grant?.canPublish && grant.canSubscribe && !grant.canPublishData &&
      grant.canPublishSources.length === 1 && grant.canPublishSources[0] === Track.sourceToProto(Track.Source.Microphone);
  }
  private startInputIfReady(room: Room) {
    if (this.stopping || this.room !== room || !this.enabled) return;
    if (!this.admittedSid || room.localParticipant.sid !== this.admittedSid) return this.stop(true);
    if (!this.hasMediaGrant(room)) {
      if (this.inputStarted) this.stop(true);
      return;
    }
    if (this.inputStarted) return;
    this.inputStarted = true;
    this.mute(this.initialMute);
  }
  mute(muted: boolean) {
    if (this.stopping || !this.room || !this.inputStarted) return;
    this.inputReady = false;
    this.muted = muted;
    const room = this.room;
    if (muted) this.control({ action: 'mute', muted: true });
    this.opening = Promise.resolve(this.opening)
      .then(async () => {
        if (this.stopping || this.muted !== muted) return;
        if (!this.hasMediaGrant(room) || room.localParticipant.sid !== this.admittedSid) return this.stop(true);
        await room.localParticipant.setMicrophoneEnabled(!muted);
        if (this.stopping || this.muted !== muted) return;
        if (!this.hasMediaGrant(room) || room.localParticipant.sid !== this.admittedSid) return this.stop(true);
        if (!muted) this.control({ action: 'mute', muted: false });
        this.inputReady = true;
        if (room.state !== ConnectionState.Connected) return;
        clearTimeout(this.deadline);
        this.patch({ phase: muted ? 'muted' : 'listening' });
      })
      .catch(() => this.stop(true));
  }
  async start(ticket: () => Promise<VoiceResponse>) {
    this.patch({ phase: 'connecting' });
    this.deadline = setTimeout(() => this.stop(true), 24000);
    try {
      if (this.stopping) return;
      const result = await ticket();
      if (this.stopping) return;
      if (!('ticket' in result)) throw Error('No room');
      const address = new URL(result.url);
      if (address.protocol !== 'wss:' || address.username || address.password || address.search || address.hash)
        throw Error('Invalid room address');
      this.connect = () => (this.desktop ? this.desktop(result.ticket) : new WebSocket(result.url));
      const socket = (this.socket = this.connect());
      socket.onopen = () =>
        this.control({ action: 'join', ticket: result.ticket, platform: this.desktop ? 'Desktop' : 'Web' });
      socket.onmessage = ({ data }) => {
        try {
          if (typeof data !== 'string') throw Error('Expected control event');
          this.receive(JSON.parse(data));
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
    data: RoomState & {
      type: string;
      proof?: string;
      request?: string;
      platform?: string;
      muted?: boolean;
      livekit?: { url: string; token: string };
    },
  ) {
    if (this.confirmed) return;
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
    if (data.type === 'enabled' && this.room && !this.enabled) {
      if (!this.admittedSid || this.room.localParticipant.sid !== this.admittedSid) return this.stop(true);
      this.enabled = true;
      this.startInputIfReady(this.room);
      return;
    }
    if (data.type !== 'active' || !this.admitted || this.opening) return;
    if (!data.livekit) throw Error('Missing LiveKit grant');
    this.ack = performance.now();
    this.timer = setInterval(() => {
      if (performance.now() - this.ack > 12000) this.stop(true);
      else this.control({ action: 'beat' });
    }, 4000);
    this.opening = this.connectAudio(data.livekit).catch(() => this.stop(true));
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
    for (const track of this.outputs.keys()) this.detach(track);
    for (const pub of this.room?.localParticipant.audioTrackPublications.values() ?? []) pub.track?.stop();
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
    if (this.closed) return this.receipt();
    if (this.releasing) return;
    this.releasing = true;
    void (async () => {
      await this.opening;
      const room = this.room;
      if (room) {
        const audio = [...room.localParticipant.audioTrackPublications.values()].map((p) => p.track?.mediaStreamTrack);
        await room.disconnect(true);
        if (room.state !== ConnectionState.Disconnected || audio.some((t) => t && t.readyState !== 'ended'))
          throw Error('LiveKit media still active');
        this.room = undefined;
      }
      this.closed = true;
      if (this.view.phase === 'unconfirmed') this.patch({ localClosed: true });
      if (!this.admitted && !this.asked) {
        clearTimeout(this.deadline);
        this.confirmed = true;
        this.socket?.close();
        this.patch({ phase: 'ended' });
      } else this.receipt();
    })()
      .catch(() => this.patch({ phase: 'unconfirmed' }))
      .finally(() => {
        this.releasing = false;
      });
  }
}
