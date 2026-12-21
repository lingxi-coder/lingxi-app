import { randomUUID } from 'node:crypto';
import type { RpcPeer } from '@lingxi/bridge-client/remote';
import type { PeerLink } from '../remoteControl/peerHost.js';
import type { BotLiveRelay, LiveEndpoint } from './botLiveRelay.js';
import { voiceRpc, type Exchange, type Listing, type Reservation } from './voiceExchange.js';

type Body = Record<string, unknown>;
type Probe = {
  stamp: string;
  endpoint: LiveEndpoint;
  ticket: string;
  until: number;
  remote?: Listing;
  bot: string;
  model: string;
};
type Remote = {
  probe: Probe;
  abort: AbortController;
  peer?: PeerLink;
  rpc?: RpcPeer;
  ready: boolean;
  requested?: boolean;
  offline?: boolean;
  receipt?: string;
  finishing?: Promise<void>;
};
type Hosted = {
  uid: string;
  session: string;
  authority: Reservation;
  peers: Set<PeerLink>;
  pendingReceipt?: { proof: string; endpoint: LiveEndpoint; ticket: string };
  releasing?: Promise<void>;
};
function deny(): never {
  throw new Error('VOICE_UNAVAILABLE');
}
const same = (a: LiveEndpoint, b: LiveEndpoint) =>
  a.uid === b.uid && a.device === b.device && a.connection === b.connection && a.session === b.session;

/** One account, one originating Agent. A second host connects a virtual
 * device to that Agent, without migrating prompts, keys or tool authority. */
export class AccountCalls {
  private exchange?: Exchange;
  private readonly probes = new Map<string, Probe>();
  private claiming?: Probe;
  private hosted?: Hosted;
  private remote?: Remote;
  constructor(private readonly local: BotLiveRelay) {}
  bind(exchange: Exchange) {
    this.exchange = exchange;
  }
  get active() {
    return !!this.hosted || !!this.claiming || !!this.remote || this.local.active;
  }

  async receive(e: LiveEndpoint, msg: unknown): Promise<unknown> {
    const exchange = this.exchange;
    if (!exchange || !msg || typeof msg !== 'object' || Array.isArray(msg)) deny();
    const body = msg as Body;
    const { ticket, action } = body;
    if (typeof ticket !== 'string' || !/^[a-zA-Z0-9-]{16,64}$/.test(ticket)) deny();
    const remote = this.remote;
    if (remote) {
      if (!same(remote.probe.endpoint, e) || remote.probe.ticket !== ticket) deny();
      if (remote.offline) {
        // The original endpoint may still acknowledge shutdown after detach.
        // A new channel can only return the capability issued to that endpoint.
        if (action !== 'end' || body.captureClosed !== true || body.playbackClosed !== true) deny();
        remote.finishing ??= this.finishOffline(exchange, remote).finally(() => {
          remote.finishing = undefined;
        });
        await remote.finishing;
        if (this.remote !== remote) deny();
        this.remote = undefined;
        return { closed: true };
      }
      if (action === 'end' && !remote.requested) {
        if (body.captureClosed !== true || body.playbackClosed !== true) deny();
        this.disconnect(remote);
        return { closed: true };
      }
      if (
        !remote.rpc ||
        (!remote.ready && action !== 'end') ||
        !['input', 'beat', 'mute', 'interrupt', 'played', 'release', 'end'].includes(String(action))
      )
        deny();
      if (action !== 'end' && !e.current()) deny();
      const result = await remote.rpc.request<Body>('bot.voice', body, { timeoutMs: 5000 });
      if (result.closed === true) this.disconnect(remote);
      return result;
    }
    if (action === 'probe') {
      if (!e.current() || this.claiming || Object.keys(body).length !== 2) deny();
      const slot = this.hosted ? undefined : await exchange.inspect(e.uid);
      if (!e.current() || this.claiming || this.remote || (slot && this.hosted)) deny();
      const reply = slot
        ? { stamp: randomUUID(), from: slot.label + ' · ' + slot.bot, model: slot.model, bot: slot.bot }
        : ((await this.local.receive(e, body)) as Body);
      if (typeof reply.stamp !== 'string' || typeof reply.bot !== 'string' || typeof reply.model !== 'string') deny();
      if (this.probes.size >= 64) this.probes.clear();
      this.probes.set(reply.stamp, {
        stamp: reply.stamp,
        endpoint: e,
        ticket,
        until: performance.now() + 60000,
        remote: slot,
        bot: reply.bot,
        model: reply.model,
      });
      return reply;
    }
    if (action === 'start' || action === 'take') {
      const probe = this.probes.get(String(body.stamp));
      if (
        !probe ||
        body.stamp !== probe.stamp ||
        Object.keys(body).length !== 3 ||
        !same(probe.endpoint, e) ||
        probe.ticket !== ticket ||
        !e.current() ||
        !probe.endpoint.current() ||
        performance.now() > probe.until ||
        this.claiming
      )
        deny();
      this.probes.delete(probe.stamp);
      if (probe.remote) {
        if (action !== 'take' || this.active) deny();
        const pending: Remote = { probe, abort: new AbortController(), ready: false };
        this.remote = pending;
        void this.connect(pending, exchange, probe.remote);
        return { accepted: true };
      }
      if (action === 'start') {
        if (this.active) deny();
        this.claiming = probe;
        let revoked = false;
        let subscribed: Reservation | undefined;
        try {
          const authority = await exchange.reserve(
            e,
            probe.bot,
            probe.model,
            (link, label) => this.accept(link, label),
            () => {
              revoked = true;
              if (subscribed && this.hosted?.authority === subscribed) this.local.invalidate();
            },
          );
          subscribed = authority;
          if (revoked || this.claiming !== probe || !e.current()) {
            await authority.release();
            deny();
          }
          this.hosted = { uid: e.uid, session: e.session, authority, peers: new Set() };
        } finally {
          if (this.claiming === probe) this.claiming = undefined;
        }
      }
    }
    if (action === 'end' && this.claiming && same(this.claiming.endpoint, e) && ticket === this.claiming.ticket)
      this.claiming = undefined;
    return this.forward(e, body);
  }

  private async finishOffline(exchange: Exchange, remote: Remote) {
    const { endpoint, ticket, remote: slot } = remote.probe;
    const current = await exchange.inspect(endpoint.uid);
    if (!slot) deny();
    if (current?.id !== slot.id) return;
    if (!remote.receipt) deny();
    const peer = await exchange.dial(endpoint.uid, slot, endpoint.label, AbortSignal.timeout(12000));
    try {
      const result = await voiceRpc(peer).request<Body>(
        'bot.voice',
        {
          action: 'finish',
          ticket,
          proof: remote.receipt,
          captureClosed: true,
          playbackClosed: true,
        },
        { timeoutMs: 5000 },
      );
      if (result.closed !== true) deny();
    } finally {
      peer.close('Receipt returned');
    }
  }

  private async forward(e: LiveEndpoint, body: Body) {
    const owner = this.hosted;
    try {
      return await this.local.receive(
        {
          ...e,
          beforeReady: async () => {
            if (!owner || this.hosted !== owner || owner.releasing) deny();
            await owner.authority.publish(e.label);
            if (this.hosted !== owner || owner.releasing) deny();
          },
          publish: (packet) => {
            if (packet.type === 'closed')
              queueMicrotask(() => {
                void this.releaseIdle().catch(() => {});
              });
            e.publish(packet);
          },
        },
        body,
      );
    } finally {
      await this.releaseIdle();
    }
  }

  private async releaseIdle() {
    const owner = this.hosted;
    if (!owner || this.local.active) return;
    if (!owner.releasing)
      owner.releasing = owner.authority.release().then(
        () => {
          if (this.hosted === owner) this.hosted = undefined;
          // Allow the last request to return its authenticated closure receipt.
          for (const link of owner.peers) setTimeout(() => link.close('Voice ended'), 1500).unref?.();
        },
        (error) => {
          owner.releasing = undefined;
          throw error;
        },
      );
    await owner.releasing;
  }

  private accept(link: PeerLink, label: string) {
    const owner = this.hosted;
    if (!owner || owner.releasing || owner.peers.size >= 3) {
      link.close('No call');
      return;
    }
    owner.peers.add(link);
    const connection = 'voice-' + link.connId;
    const rpc = voiceRpc(link);
    const endpoint: LiveEndpoint = {
      uid: owner.uid,
      session: owner.session,
      connection,
      device: connection,
      label,
      current: () => this.hosted === owner && !owner.releasing && link.connected,
      publish: (event) => {
        const { session_id: _, ...packet } = event;
        if (packet.type === 'ready' && typeof packet.ticket === 'string') {
          // Never expose the receipt capability to the renderer or Firestore.
          const proof = randomUUID();
          owner.pendingReceipt = { proof, endpoint, ticket: packet.ticket };
          packet.proof = proof;
        }
        void rpc.notify('bot.voice.event', packet).catch(() => link.close('Voice offline'));
      },
    };
    link.onClose(() => {
      owner.peers.delete(link);
      this.local.close(connection);
      void this.releaseIdle().catch(() => {});
    });
    // A voice-only peer has no entry to the regular command gateway.
    rpc.onRequest(async (method, input) => {
      const body = input as Body;
      if (method !== 'bot.voice' || !body || body.action === 'start' || !endpoint.current()) deny();
      if (body.action === 'finish') {
        const old = owner.pendingReceipt;
        if (
          !old ||
          old.proof !== body.proof ||
          old.ticket !== body.ticket ||
          old.endpoint.current() ||
          body.captureClosed !== true ||
          body.playbackClosed !== true
        )
          deny();
        const result = await this.forward(old.endpoint, {
          ticket: old.ticket,
          action: 'end',
          captureClosed: true,
          playbackClosed: true,
        });
        if (owner.pendingReceipt === old) owner.pendingReceipt = undefined;
        return result;
      }
      const result = await this.forward(endpoint, body);
      if (result.closed === true && owner.pendingReceipt?.endpoint === endpoint) owner.pendingReceipt = undefined;
      return result;
    });
  }

  private async connect(remote: Remote, exchange: Exchange, slot: Listing) {
    const { endpoint, ticket } = remote.probe;
    try {
      const peer = await exchange.dial(endpoint.uid, slot, endpoint.label, remote.abort.signal);
      if (this.remote !== remote || !endpoint.current()) {
        peer.close('Cancelled');
        deny();
      }
      remote.peer = peer;
      const rpc = (remote.rpc = voiceRpc(peer));
      peer.onClose(() => this.disconnect(remote, true));
      rpc.onNotification((method, input) => {
        const event = input as Body;
        if (this.remote !== remote || method !== 'bot.voice.event' || event?.ticket !== ticket) return;
        if (!endpoint.current()) {
          this.disconnect(remote, true);
          return;
        }
        const { proof, ...packet } = event;
        if (event.type === 'ready') {
          if (typeof proof !== 'string') {
            this.disconnect(remote, true);
            return;
          }
          remote.receipt = proof;
          remote.ready = true;
        }
        endpoint.publish({ ...packet, session_id: endpoint.session });
      });
      const probe = await rpc.request<Body>('bot.voice', { action: 'probe', ticket });
      if (
        !probe.from ||
        probe.model !== slot.model ||
        probe.bot !== slot.bot ||
        !endpoint.current() ||
        this.remote !== remote
      )
        deny();
      remote.requested = true;
      await rpc.request('bot.voice', { action: 'take', ticket, stamp: probe.stamp });
    } catch {
      this.disconnect(remote, true);
    }
  }
  private disconnect(remote: Remote, notify = false) {
    if (this.remote !== remote || remote.offline) return;
    // Losing the data channel after ready provides no evidence that the origin
    // has released the account. A local end must not fabricate that receipt.
    if (notify && remote.ready) remote.offline = true;
    else this.remote = undefined;
    remote.abort.abort();
    remote.peer?.close('Voice released');
    if (notify) {
      const { ticket, endpoint } = remote.probe;
      try {
        endpoint.publish({ type: 'closed', ticket, session_id: endpoint.session });
      } catch {
        /* detached */
      }
    }
  }
  close(connection: string, session?: string) {
    const match = (e: LiveEndpoint) => e.connection === connection && (!session || session === e.session);
    for (const [id, p] of this.probes) if (match(p.endpoint)) this.probes.delete(id);
    if (this.claiming && match(this.claiming.endpoint)) this.claiming = undefined;
    if (this.remote && match(this.remote.probe.endpoint)) {
      const r = this.remote;
      if (!r.requested) this.disconnect(r, true);
      else {
        // Allow the bound client to finish its media shutdown after detach.
        try {
          r.probe.endpoint.publish({ type: 'closed', ticket: r.probe.ticket, session_id: r.probe.endpoint.session });
        } catch {}
        setTimeout(() => this.disconnect(r, true), 8000).unref?.();
      }
    }
    this.local.close(connection, session);
    void this.releaseIdle().catch(() => {});
  }
}
