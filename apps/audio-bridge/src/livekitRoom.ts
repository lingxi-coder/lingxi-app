import { randomUUID } from 'node:crypto';
import { AccessToken, RoomServiceClient, TrackSource as GrantSource } from 'livekit-server-sdk';
import {
  AudioFrame,
  AudioSource,
  AudioStream,
  LocalAudioTrack,
  Room,
  RoomEvent,
  TrackPublishOptions,
  TrackSource,
  type RemoteTrackPublication,
  type RemoteParticipant,
  type RemoteTrack,
} from '@livekit/rtc-node';

export const samples = 960;
export type LiveKitConfig = { url: string; key: string; secret: string };
export type SeatMedia = {
  ticket(): Promise<{ url: string; token: string }>;
  confirm(sid: string): Promise<void>;
  mute(muted: boolean): void;
  close(): Promise<void>;
};
export interface RoomMedia {
  seat(name: string, input: (pcm: Int16Array) => void, lost: () => void): SeatMedia;
  listen(enabled: boolean): void;
  cut(): void;
  play(pcm: Int16Array, signal: AbortSignal): Promise<void>;
  close(): Promise<void>;
}
type Participant = { sid?: string; muted: boolean; input: (pcm: Int16Array) => void; lost: () => void };
type Reader = ReturnType<AudioStream['getReader']>;
const mic = TrackSource.SOURCE_MICROPHONE;
// Match the LiveKit speech preset used by the Web, iOS and Android SDKs.
export function speechPublishOptions() {
  return new TrackPublishOptions({ source: mic, audioEncoding: { maxBitrate: 24_000n }, dtx: true });
}

// LiveKit v1.14 accepts a cutoff within 60 s of its clock. The cutoff must
// strictly exceed the SFU-issued refresh JWT's whole-second nbf. Identities
// are single-use, so a future cutoff never blocks a legitimate next seat.
const maxClockSkewMs = 10_000;
const revocationLeadSeconds = 30;
const denied = () => {
  throw Error('LiveKit admission failed');
};

export function liveKitConfig(env: NodeJS.ProcessEnv, demo: boolean): LiveKitConfig {
  const { LIVEKIT_URL: url, LIVEKIT_API_KEY: key, LIVEKIT_API_SECRET: secret } = env;
  if (!url || !key || !secret) throw Error('Missing LiveKit configuration');
  const endpoint = new URL(url);
  if (
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    endpoint.pathname !== '/' ||
    (endpoint.protocol !== 'wss:' && !(demo && endpoint.protocol === 'ws:' && endpoint.hostname === '127.0.0.1')) ||
    (!demo && (key === 'devkey' || secret.length < 32))
  )
    throw Error('Invalid LiveKit configuration');
  return { url: endpoint.origin, key, secret };
}

export class LiveKitRoom implements RoomMedia {
  private readonly admin: RoomServiceClient;
  private readonly room = new Room();
  private readonly seats = new Map<string, Participant>();
  private readonly readers = new Map<string, Reader>();
  private readonly revocations = new Set<Promise<void>>();
  private readonly subscriptions = new WeakMap<RemoteTrackPublication, boolean>();
  private readonly source = new AudioSource(48000, 1, 40);
  private readonly track = LocalAudioTrack.createAudioTrack('approved-replies', this.source);
  private listening = false;
  private revision = 0;
  private closed = false;
  private created = false;
  private shutdown?: Promise<void>;
  private constructor(
    private readonly config: LiveKitConfig,
    private readonly id: string,
    private readonly lost: () => void,
  ) {
    this.admin = new RoomServiceClient(config.url.replace(/^ws/, 'http'), config.key, config.secret);
  }
  static async open(config: LiveKitConfig, id: string, lost: () => void) {
    const media = new LiveKitRoom(config, 'voice-' + id, lost);
    try {
      await media.createAndCheckAdmission();
      await media.start();
      return media;
    } catch (error) {
      await media.close().catch(() => {});
      throw error;
    }
  }
  private token(identity: string, name: string, service: boolean) {
    const token = new AccessToken(this.config.key, this.config.secret, { identity, name, ttl: 30 });
    // New participant tokens have no media privileges until the same
    // authenticated control session confirms the actual LiveKit SID.
    token.addGrant({
      room: this.id,
      roomJoin: true,
      canPublish: service,
      canSubscribe: service,
      canPublishData: false,
      canPublishSources: service ? [GrantSource.MICROPHONE] : [],
    });
    return token.toJwt();
  }
  // Verify the configured self-hosted SFU actually enforces revocation before
  // admitting anyone. A successful RemoveParticipant on a connected identity
  // alone does not prove that refreshed JWTs will be refused at reconnect.
  private async createAndCheckAdmission() {
    const identity = randomUUID();
    const token = await this.token(identity, '', false);
    const validate = async () => {
      const response = await fetch(this.config.url.replace(/^ws/, 'http') + '/rtc/validate', {
        headers: { Authorization: 'Bearer ' + token },
        redirect: 'error',
        signal: AbortSignal.timeout(4000),
      });
      const serverDate = Date.parse(response.headers.get('date') ?? '');
      const text = await response.text();
      if (!Number.isFinite(serverDate) || Math.abs(Date.now() - serverDate) > maxClockSkewMs) return denied();
      return { status: response.status, text };
    };
    // Refuse a gateway that would allow a stale credential to recreate
    // a deleted room. Never delete an existing room on a name collision.
    if ((await validate()).status !== 404) return denied();
    await this.admin.createRoom({ name: this.id, maxParticipants: 33, emptyTimeout: 20 });
    this.created = true;
    const valid = await validate();
    if (valid.status !== 200 || valid.text !== 'success') return denied();
    await this.remove(identity);
    const retired = await validate();
    if (retired.status !== 401 || !/revoked/i.test(retired.text)) return denied();
  }
  private async start() {
    this.room.on(RoomEvent.Disconnected, () => {
      if (!this.closed) this.lost();
    });
    this.room.on(RoomEvent.Reconnecting, () => {
      if (!this.closed) this.lost();
    });
    this.room.on(RoomEvent.ParticipantConnected, (p) => {
      // Reject a replacement SID even before revocation has propagated.
      const owner = this.seats.get(p.identity);
      if (!owner || (owner.sid && owner.sid !== p.sid)) {
        void this.remove(p.identity).catch(() => this.lost());
        if (owner) owner.lost();
      }
    });
    this.room.on(RoomEvent.ParticipantDisconnected, (p) => {
      const seat = this.seats.get(p.identity);
      if (seat?.sid && seat.sid === p.sid) seat.lost();
    });
    this.room.on(RoomEvent.TrackPublished, (pub, p) => this.subscribe(pub, p));
    this.room.on(RoomEvent.TrackSubscribed, (track, pub, p) => {
      void this.read(track, pub, p).catch(() => {
        if (!this.closed) this.lost();
      });
    });
    this.room.on(RoomEvent.TrackUnsubscribed, (_, pub, p) => {
      if (pub.sid) this.cancel(pub.sid);
      // A revoke can race a later, independent approval of the same track.
      if (!this.closed && this.allowed(p) && pub.source === mic && this.subscriptions.get(pub)) pub.setSubscribed(true);
    });
    await this.room.connect(this.config.url, await this.token(randomUUID(), 'LingXi Bot', true), {
      autoSubscribe: false,
      dynacast: false,
    });
    await this.room.localParticipant!.publishTrack(this.track, speechPublishOptions());
  }
  private allowed(p: RemoteParticipant) {
    const seat = this.seats.get(p.identity);
    return !this.closed && this.listening && seat?.sid && seat.sid === p.sid && !seat.muted ? seat : undefined;
  }
  private cancel(sid: string) {
    const reader = this.readers.get(sid);
    this.readers.delete(sid);
    if (reader) void reader.cancel().catch(() => {});
  }
  private subscribe(pub: RemoteTrackPublication, p: RemoteParticipant) {
    const allowed = pub.source === mic && !!this.allowed(p);
    if (!pub.sid) return;
    if (!allowed) this.cancel(pub.sid);
    if ((this.subscriptions.get(pub) ?? pub.subscribed) !== allowed) {
      this.subscriptions.set(pub, allowed);
      pub.setSubscribed(allowed);
    }
  }
  private refresh() {
    for (const p of this.room.remoteParticipants.values()) {
      for (const pub of p.trackPublications.values()) this.subscribe(pub, p);
    }
  }
  listen(enabled: boolean) {
    if (this.closed || this.listening === enabled) return;
    this.listening = enabled;
    this.refresh();
  }
  private async read(track: RemoteTrack, pub: RemoteTrackPublication, p: RemoteParticipant) {
    if (!pub.sid) return;
    const owner = this.allowed(p);
    if (!owner || pub.source !== mic) {
      this.subscriptions.set(pub, false);
      pub.setSubscribed(false);
      return;
    }
    this.cancel(pub.sid);
    const reader = new AudioStream(track, { sampleRate: 48000, numChannels: 1, frameSizeMs: 20 }).getReader();
    this.readers.set(pub.sid, reader);
    try {
      while (this.allowed(p) === owner && this.readers.get(pub.sid) === reader) {
        const next = await reader.read();
        if (next.done) break;
        const pcm = next.value.data;
        try {
          if (this.allowed(p) !== owner || this.readers.get(pub.sid) !== reader) break;
          if (pcm.length !== samples) throw Error('Invalid LiveKit audio frame');
          owner.input(pcm);
        } finally {
          pcm.fill(0);
        }
      }
    } finally {
      if (this.readers.get(pub.sid) === reader) this.cancel(pub.sid);
    }
  }
  private async remove(identity: string) {
    const start = performance.now();
    const revokeTokenTs = BigInt(Math.floor(Date.now() / 1000) + revocationLeadSeconds);
    await this.admin.removeParticipant(this.id, identity, { revokeTokenTs });
    // A delayed RPC may have allowed another refresh beyond our cutoff.
    // Let revokeSeat retry with a fresh timestamp, or fail closed.
    if (performance.now() - start >= revocationLeadSeconds * 1000 - maxClockSkewMs - 1000)
      throw Error('SFU revocation deadline exceeded');
  }
  private async revokeSeat(identity: string) {
    // A disconnect may retire the SFU participant while its removal RPC is
    // in flight. Retry once for this single-use identity, with a fresh cutoff
    // covering any token refreshed while the first RPC was outstanding.
    try {
      await this.remove(identity);
    } catch {
      await this.remove(identity);
    }
    // Absence alone cannot prove that the join and refresh tokens were revoked.
    if ((await this.admin.listParticipants(this.id)).some((p) => p.identity === identity))
      throw Error('SFU removal unconfirmed');
  }
  seat(name: string, input: Participant['input'], lost: () => void): SeatMedia {
    if (this.closed) return denied();
    const identity = randomUUID();
    const seat: Participant = { input, lost, muted: false };
    this.seats.set(identity, seat);
    let issued = false,
      confirmed = false,
      ending: Promise<void> | undefined;
    const current = () => this.seats.get(identity) === seat && !this.closed;
    const shutdown = async () => {
      this.seats.delete(identity);
      this.refresh();
      if (this.closed) return this.close();
      if (!issued) return;
      const revocation = this.revokeSeat(identity);
      this.revocations.add(revocation);
      try {
        await revocation;
      } finally {
        this.revocations.delete(revocation);
      }
      // Wait for room teardown only after leaving the set it drains.
      if (this.closed) await this.close();
    };
    return {
      ticket: async () => {
        if (!current() || issued) return denied();
        issued = true;
        const token = await this.token(identity, name, false);
        if (!current()) return denied();
        return { url: this.config.url, token };
      },
      confirm: async (sid) => {
        if (!current() || !issued || confirmed || !/^PA_[a-zA-Z0-9_-]{1,64}$/.test(sid)) return denied();
        confirmed = true;
        const participant = await this.admin.getParticipant(this.id, identity);
        if (!current() || participant.sid !== sid) return denied();
        const active = await this.admin.updateParticipant(this.id, identity, {
          permission: {
            canPublish: true,
            canPublishSources: [GrantSource.MICROPHONE],
            canSubscribe: true,
            canPublishData: false,
            canUpdateMetadata: false,
          },
        });
        if (
          !current() ||
          active.sid !== sid ||
          !active.permission?.canSubscribe ||
          !active.permission.canPublish ||
          active.permission.canPublishData ||
          active.permission.canPublishSources.length !== 1 ||
          active.permission.canPublishSources[0] !== GrantSource.MICROPHONE
        ) {
          await this.remove(identity).catch(() => this.lost());
          return denied();
        }
        seat.sid = sid;
        this.refresh();
      },
      mute: (muted) => {
        seat.muted = muted;
        this.refresh();
      },
      close: () =>
        (ending ??= shutdown().catch((error) => {
          ending = undefined;
          throw error;
        })),
    };
  }
  cut() {
    this.revision++;
    if (!this.closed) this.source.clearQueue();
  }
  async play(pcm: Int16Array, signal: AbortSignal) {
    const revision = this.revision;
    const stop = () => this.cut();
    signal.addEventListener('abort', stop, { once: true });
    try {
      for (let offset = 0; offset < pcm.length; offset += samples) {
        if (this.closed || signal.aborted || revision !== this.revision || !this.listening) return;
        const data = new Int16Array(samples);
        data.set(pcm.subarray(offset, offset + samples));
        try {
          await this.source.captureFrame(new AudioFrame(data, 48000, 1, samples));
        } finally {
          data.fill(0);
        }
      }
      await this.source.waitForPlayout();
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }
  close(): Promise<void> {
    if (this.shutdown) return this.shutdown;
    this.cut();
    this.closed = true;
    for (const sid of this.readers.keys()) this.cancel(sid);
    this.seats.clear();
    this.shutdown = (async () => {
      // Dropping the last member starts seat.close() and room.close() in
      // the same turn. Keep the SFU room alive for pending admin RPCs.
      // Each caller still observes failure of its own revocation.
      await Promise.allSettled(this.revocations);
      try {
        await this.room.disconnect();
      } finally {
        try {
          await this.track.close(true);
        } finally {
          if (this.created) await this.admin.deleteRoom(this.id);
        }
      }
    })();
    return this.shutdown;
  }
}
