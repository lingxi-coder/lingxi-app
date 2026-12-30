import { randomBytes, randomUUID } from 'node:crypto';
import { MessageTransport, RpcPeer, DEFAULT_STUN_URLS } from '@lingxi/bridge-client/remote';
import type { RtcIceServer } from '../../shared/remoteRtc.js';
import type { TeamsService } from '../teams/service.js';
import type { PeerHost, PeerLink } from '../remoteControl/peerHost.js';
import type { LiveEndpoint } from './botLiveRelay.js';

type Connection = { conn: string; label: string; sdp: string; answer?: string; until: number };
export interface Listing {
  id: string;
  model: string;
  label: string;
  bot: string;
  ready?: boolean;
  offer?: Connection;
}
export interface Exchange {
  inspect(uid: string): Promise<Listing | undefined>;
  reserve(
    endpoint: LiveEndpoint,
    bot: string,
    model: string,
    attach: (link: PeerLink, label: string) => void,
    lost: () => void,
  ): Promise<Reservation>;
  dial(uid: string, slot: Listing, label: string, signal: AbortSignal): Promise<PeerLink>;
}
export interface Reservation {
  publish(label: string): Promise<void>;
  release(): Promise<void>;
}

// Some SDK operations do not accept a signal (notably token and Firestore
// initialization). Bound the caller's wait as well as the HTTP request itself.
function duringDial<T>(signal: AbortSignal, task: Promise<T>, discard?: (value: T) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
    task.then(value => {
      signal.removeEventListener('abort', cancel);
      if (signal.aborted) discard?.(value);
      else resolve(value);
    }, error => {
      signal.removeEventListener('abort', cancel);
      reject(error);
    });
  });
}

function waitOpen(link: PeerLink, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('Voice link unavailable'));
    if (signal.aborted) {
      fail();
      return;
    }
    signal.addEventListener('abort', fail, { once: true });
    link.onState((state) => {
      signal.removeEventListener('abort', fail);
      if (state === 'connected') resolve();
      else fail();
    });
    link.onClose(fail);
  });
}

export function voiceRpc(link: PeerLink) {
  return new RpcPeer(new MessageTransport(link));
}

/** The Firestore document is signalling only. Each account has a single
 * server-owned reservation. The authority is private to its originating host. */
export class VoiceExchange implements Exchange {
  constructor(
    private readonly teams: Pick<TeamsService, 'firestore' | 'voiceSeat'>,
    private readonly peers: Pick<PeerHost, 'offer' | 'answer' | 'accept' | 'link'>,
    private readonly ice: readonly RtcIceServer[] = DEFAULT_STUN_URLS.map(url => ({ urls: [url] })),
  ) {}
  private async send(uid: string, body: Record<string, unknown>, signal?: AbortSignal) {
    const result = await this.teams.voiceSeat<{ ok: boolean }>(uid, body, signal);
    if (result?.ok !== true) throw new Error('Voice authority changed');
  }
  async inspect(uid: string) {
    const value = await this.teams.voiceSeat<Listing & { available?: boolean }>(uid, { action: 'inspect' });
    if (value?.available === true) return;
    if (!value?.id || !value.model || !value.bot || !value.label) throw new Error('Account in use');
    return value;
  }
  private async watch(uid: string, id: string, onState: (state: Listing) => void, lost: () => void, signal?: AbortSignal) {
    const { db, sdk } = await this.teams.firestore(uid);
    signal?.throwIfAborted();
    let synced = false;
    return sdk.onSnapshot(
      sdk.doc(db, 'users', uid, 'voiceState', 'current'),
      { includeMetadataChanges: true },
      (snapshot) => {
        const state = snapshot.data() as Listing | undefined;
        // Never act on a cached grant. Losing a synchronized subscription
        // silences the owner, even when the SDK still has a local copy.
        if (snapshot.metadata.fromCache) {
          if (synced) lost();
          return;
        }
        synced = true;
        if (state?.id !== id || snapshot.metadata.hasPendingWrites) {
          lost();
          return;
        }
        onState(state);
      },
      lost,
    );
  }
  async reserve(
    endpoint: LiveEndpoint,
    bot: string,
    model: string,
    attach: (link: PeerLink, label: string) => void,
    lost: () => void,
  ) {
    const uid = endpoint.uid;
    const key = { id: randomUUID(), proof: randomBytes(32).toString('base64url') };
    const send = (action: string, fields: Record<string, unknown> = {}) =>
      this.send(uid, { ...key, action, ...fields });
    let stop: (() => void) | undefined, negotiating: string | undefined;
    let closed = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const release = async () => {
      clearTimeout(deadline);
      closed = true;
      stop?.();
      await send('release');
    };
    const answer = async (offer: Connection) => {
      const { conn } = offer;
      let link: PeerLink | undefined;
      try {
        const sdp = await this.peers.answer(conn, offer.sdp, this.ice);
        link = this.peers.link(conn);
        if (closed) throw new Error();
        attach(link, offer.label);
        await send('answer', { conn, sdp });
        await waitOpen(link, AbortSignal.timeout(12000));
      } catch {
        link?.close('Voice setup failed');
      } finally {
        if (!closed) await send('clear', { conn }).catch(() => {});
        if (negotiating === conn) negotiating = undefined;
      }
    };
    try {
      await send('claim', { label: endpoint.label, model, bot });
      let synced = false;
      let confirm!: () => void;
      const initial = new Promise<void>((resolve) => {
        confirm = resolve;
      });
      const unavailable = () => {
        if (!closed) lost();
        confirm();
      };
      deadline = setTimeout(unavailable, 15000);
      stop = await this.watch(
        uid,
        key.id,
        (state) => {
          clearTimeout(deadline);
          synced = true;
          confirm();
          const offer = state.offer;
          if (!closed && offer && !offer.answer && !negotiating) {
            negotiating = offer.conn;
            void answer(offer);
          }
        },
        unavailable,
      );
      await initial;
      if (!synced) throw new Error('Voice authority not synchronized');
      return { publish: (label: string) => send('publish', { label }), release };
    } catch (error) {
      await release().catch(() => {});
      throw error;
    }
  }
  async dial(uid: string, slot: Listing, label: string, abort: AbortSignal) {
    const conn = randomBytes(16).toString('base64url');
    const signal = AbortSignal.any([abort, AbortSignal.timeout(18000)]);
    signal.throwIfAborted();
    const sdp = await duringDial(signal, this.peers.offer(conn, this.ice),
      () => this.peers.link(conn).close('Voice connection cancelled'));
    const link = this.peers.link(conn);
    let stop: (() => void) | undefined;
    let accepted = false;
    try {
      signal.throwIfAborted();
      await duringDial(signal, this.send(uid, { action: 'offer', id: slot.id, conn, label, sdp }, signal));
      signal.throwIfAborted();
      stop = await duringDial(signal, this.watch(
        uid,
        slot.id,
        (state) => {
          if (!accepted && state.offer?.conn === conn && state.offer.answer) {
            accepted = true;
            try {
              this.peers.accept(conn, state.offer.answer);
            } catch {
              link.close('Voice answer invalid');
            }
          }
        },
        () => link.close('Voice authority lost'),
        signal,
      ), unsubscribe => unsubscribe());
      await waitOpen(link, signal);
      signal.throwIfAborted();
      return link;
    } catch (error) {
      link.close('Voice connection failed');
      throw error;
    } finally {
      stop?.();
    }
  }
}
