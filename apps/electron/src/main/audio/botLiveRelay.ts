import { randomUUID } from 'node:crypto';
import { realtimeAccountIssue, realtimeFailureEvent, type AudioAccountIssue } from '../../shared/audioAccountIssue.js';
import { AudioSeats, type Lease } from '../../../../audio-bridge/src/audioSeats.js';
import type { RealtimeAudioRuntime } from './realtimeAudioController.js';
import { realtimeDestination } from '../../shared/realtimeAudio.js';

type DestinationArgs = Parameters<typeof realtimeDestination>;
export function botLiveTarget(snapshot: DestinationArgs[0], config: DestinationArgs[1],
  sessionId: string, revision: number, botId: string, botRevision: number) {
  const destination = realtimeDestination(snapshot, config, sessionId, revision);
  const capability = snapshot?.realtimeReadiness;
  if (!botId || !destination || config.conversation.interaction !== 'interruptible' ||
    config.conversation.cloud.binding !== 'follow_session' || capability?.agentDuplex !== true ||
    capability.defaultModelId !== destination.model) return;
  const { profileId, accountScope, model } = destination;
  return { sessionId, profileId, accountScope, model, revision, botId, botRevision };
}
type BotLiveTarget = NonNullable<ReturnType<typeof botLiveTarget>>;

// Snapshot the voice before the asynchronous capability and approval checks.
// Changing a Bot and then restoring its old voice must still invalidate an offer.
export function botVoiceGuard(saved: { revision: number; voice?: unknown }) {
  const revision = saved.revision;
  const voice = JSON.stringify(saved.voice);
  return (current: { revision: number; voice?: unknown }) =>
    current.revision === revision && JSON.stringify(current.voice) === voice;
}

export interface LiveEndpoint {
  uid: string;
  device: string;
  connection: string;
  windowId?: number;
  label: string;
  session: string;
  current(): boolean;
  beforeReady?(): Promise<void>;
  publish(event: Record<string, unknown>): void;
}
export interface LiveRoute {
  runtime: RealtimeAudioRuntime;
  target: BotLiveTarget;
  botName?:string;
  current(): boolean;
  start(operation: string): void;
}
type Party = { endpoint: LiveEndpoint; ticket: string };
interface Call {
  id: string;
  route: LiveRoute;
  owner: Party;
  lease: Lease;
  rate?: number;
  admitted: boolean;
  epoch: number;
  seq: number;
  budget: number;
  credited: number;
  out: number;
  muted: boolean;
  started: number;
  off(): void;
  timer?: ReturnType<typeof setTimeout>;
  items: Set<string>;
  expiredTakes?: Map<string, number>;
  pending?: { party: Party; request: string; deadline: number };
}

function fail(): never { throw new Error('VOICE_UNAVAILABLE'); }
function valid(endpoint: LiveEndpoint) {
  try { return endpoint.current(); } catch { return false; }
}
function matches(p: Party, e: LiveEndpoint, ticket: string) {
  const source = p.endpoint;
  return p.ticket === ticket && source.uid === e.uid && source.device === e.device &&
    source.connection === e.connection && source.session === e.session;
}
function takeKey(e: LiveEndpoint, ticket: string) {
  return JSON.stringify([e.uid, e.session, e.connection, e.device, ticket]);
}
function deliver(p: Party, event: Record<string, unknown>) {
  p.endpoint.publish({ ...event, ticket: p.ticket, session_id: p.endpoint.session });
}

// A stream is only routed between an approved connection and its existing Agent.
// Raw audio is never added to session.event, push notifications or the chat journal.
export class BotLiveRelay {
  private call?: Call;
  private opening?: Party & { cancel: AbortController };
  private awaiting?: { party: Party; lease: Lease; request: number };
  private readonly seats: AudioSeats;
  private readonly offers = new Map<string, { stamp: string; route: LiveRoute; expires: number; endpoint: LiveEndpoint }>();
  constructor(private readonly prepare: (e: LiveEndpoint) => Promise<LiveRoute | undefined>,
    private readonly authorize: (e: LiveEndpoint, target: BotLiveTarget, signal: AbortSignal) => Promise<boolean>,
    private readonly now: () => number = () => performance.now()) {
    this.seats = new AudioSeats(now);
  }
  get active() { return !!this.call || !!this.awaiting || !!this.opening; }

  async receive(e: LiveEndpoint, input: unknown) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || !e.uid || !e.session || !e.connection || !e.device) fail();
    const m = input as Record<string, unknown>;
    const ticket = m.ticket;
    if (typeof ticket !== 'string' || !/^[a-zA-Z0-9-]{16,64}$/.test(ticket)) fail();
    const action = m.action;
    const exact = (...fields: string[]) => {
      if (!Object.keys(m).every(k => ['ticket','action',...fields].includes(k))) fail();
    };
    const key = JSON.stringify([e.connection, e.session]);
    if (action === 'end') {
      exact('captureClosed','playbackClosed');
      if (m.captureClosed !== true || m.playbackClosed !== true) fail();
      if (this.opening && matches(this.opening,e,ticket)) this.cancelOpening();
      if (this.awaiting && matches(this.awaiting.party,e,ticket)) {
        this.seats.released(this.awaiting.lease, this.awaiting.request, { captureClosed:true, playbackClosed:true }, false);
        this.awaiting = undefined;
        return { closed:true };
      }
    }
    if (action === 'probe') {
      exact();
      if (!valid(e) || this.opening || this.awaiting) fail();
      const c = this.call;
      if (c && (!this.usable(c) || !c.admitted || c.pending || e.uid !== c.owner.endpoint.uid ||
        e.session !== c.owner.endpoint.session || e.device === c.owner.endpoint.device)) fail();
      const route = c?.route ?? await this.prepare(e);
      if (!route || !valid(e) || !route.current() || c !== this.call || this.opening) fail();
      const stamp = randomUUID();
      if (this.offers.size > 64) this.offers.clear();
      this.offers.set(key, { stamp, route, endpoint: e, expires: this.now() + 60000 });
      return { bot:route.botName || route.target.botId, model: route.target.model, stamp, ...(c && { from: c.owner.endpoint.label }) };
    }
    if (action === 'start' || action === 'take') {
      exact('stamp');
      const offer = this.offers.get(key);
      if (!offer || this.opening || this.awaiting || offer.stamp !== m.stamp || offer.expires < this.now() ||
          offer.endpoint.uid !== e.uid || offer.endpoint.device !== e.device ||
          !valid(offer.endpoint) || !valid(e) || !offer.route.current()) fail();
      this.offers.delete(key);
      const route = offer.route;
      const party = { endpoint: e, ticket };
      if (action === 'take') {
        const c = this.call;
        if (!c || !this.usable(c) || !c.admitted || c.route !== route || c.pending ||
            e.device === c.owner.endpoint.device || e.uid !== c.owner.endpoint.uid || e.session !== c.owner.endpoint.session) fail();
        const request = randomUUID();
        c.pending = { party, request, deadline: this.now() + 20000 };
        deliver(c.owner, { type:'offer', request, device: e.label });
        return { accepted: true };
      }
      if (this.call) fail();
      const opening = this.opening = { ...party, cancel: new AbortController() };
      try {
        if (!await this.authorize(e, route.target, opening.cancel.signal) || this.opening !== opening || !valid(e) || !route.current() || this.now() >= offer.expires) fail();
        const id = randomUUID();
        const lease = this.seats.join({ uid:e.uid, device:e.device, call:id }, true);
        if (!lease) fail();
        const c: Call = { id, route, owner:party, lease, admitted:false, epoch:1, seq:0, budget:32000, credited:this.now(), out:0, muted:false,
          started:this.now(), items:new Set(), off:()=>{} };
        this.call = c;
        this.offers.clear();
        try {
          c.off = route.runtime.onRealtimeAudioEvent(json => {
            if (this.call !== c) return;
            try { this.event(c, JSON.parse(json)); } catch { this.shutdown(c); }
          });
          c.timer = setInterval(() => this.check(c), 1000);
          c.timer.unref?.();
          route.start(id);
          if (this.call !== c) fail();
          return { accepted:true };
        } catch { this.shutdown(c); fail(); }
      } finally { if (this.opening === opening) this.cancelOpening(); }
    }
    const c = this.call;
    if (!c) {
      if (action === 'end') return { closed:true };
      fail();
    }
    if (c.pending && matches(c.pending.party,e,ticket) && action === 'end') {
      c.pending = undefined; deliver(c.owner, { type:'withdrawn' });
      return { closed:true };
    }
    if (!matches(c.owner,e,ticket)) {
      // Only an expired, never-activated applicant may acknowledge this
      // specific transfer. This cannot end or release the active owner.
      if (action === 'end' && (c.expiredTakes?.get(takeKey(e,ticket)) ?? 0) > this.now()) return { closed:true };
      fail();
    }
    if (action === 'end') {
      this.shutdown(c, true);
      return { closed:true };
    }
    if (!this.usable(c) || !valid(e)) { this.shutdown(c); fail(); }
    if (!c.admitted) fail();
    if (action === 'release') {
      exact('request','captureClosed','playbackClosed');
      const pending = c.pending;
      if (!pending || pending.request !== m.request || m.captureClosed !== true || m.playbackClosed !== true ||
          this.now() >= pending.deadline || !valid(pending.party.endpoint)) fail();
      const next = pending.party.endpoint;
      const request = this.seats.transfer(c.lease, { uid:next.uid, device:next.device, call:c.id }, true);
      if (!request) fail();
      const lease = this.seats.released(c.lease, request, { captureClosed:true, playbackClosed:true }, valid(next));
      if (!lease) { this.shutdown(c); fail(); }
      c.lease = lease;
      c.admitted = false;
      c.owner = pending.party;
      c.pending = undefined;
      c.seq = c.out = 0;
      c.budget = 32000;
      c.credited = this.now();
      c.epoch++;
      c.items.clear();
      try {
        this.send(c, {type:'interrupt'});
        this.ready(c);
      } catch { this.shutdown(c); fail(); }
      return { closed:true };
    }
    if (action === 'beat') { exact(); this.seats.heartbeat(c.lease); return { ok:true }; }
    if (!c.rate || m.epoch !== c.epoch) fail();
    if (action === 'input') {
      exact('epoch','seq','pcm');
      if (!this.seats.capture(c.lease,c.id) || c.muted || m.seq !== c.seq ||
          typeof m.pcm !== 'string' || m.pcm.length > 8600 || !/^[A-Za-z0-9+/]+={0,2}$/.test(m.pcm)) fail();
      const bytes = Buffer.from(m.pcm,'base64');
      if (!bytes.length || bytes.length > 6400 || bytes.length % 2 || bytes.toString('base64') !== m.pcm) fail();
      // One second of jitter headroom. Charge a minimum packet cost to bound tiny-frame floods.
      const now = this.now();
      c.budget = Math.min(32000, c.budget + Math.max(0,now-c.credited)*32) - Math.max(640,bytes.length);
      c.credited = now;
      if (c.budget < 0) { this.shutdown(c); fail(); }
      c.seq++;
      this.send(c, { type:'audio', audioBase64: toRate(bytes, c.rate).toString('base64') });
    } else if (action === 'mute') {
      exact('epoch','muted');
      if (typeof m.muted !== 'boolean') fail();
      c.muted = m.muted;
      this.seats.mute(c.lease,c.muted);
    } else if (action === 'interrupt') {
      exact('epoch');
      this.send(c,{type:'interrupt'});
      this.cut(c);
    } else if (action === 'played') {
      exact('epoch','out');
      if (m.out === c.out) {
        if (!c.items.size) this.send(c,{type:'playback_completed'});
        for (const itemId of c.items) this.send(c,{type:'playback_completed',itemId});
        c.items.clear();
      }
    } else fail();
    return { ok:true };
  }

  private usable(c: Call) {
    try {
      return this.call === c && valid(c.owner.endpoint) && c.route.current() &&
        this.now() - c.started < 1800000 && ['active','muted'].includes(this.seats.status(c.lease));
    } catch { return false; }
  }
  private send(c: Call, body: Record<string,unknown>) {
    c.route.runtime.realtimeAudioInput(JSON.stringify({ ...body, operationId:c.id }));
  }
  private ready(c: Call) {
    const party = c.owner;
    const admit = () => {
      if (this.call !== c || c.owner !== party) return;
      if (!this.usable(c)) return this.shutdown(c);
      this.seats.heartbeat(c.lease);
      c.admitted = true;
      deliver(party, { type:'ready', epoch:c.epoch, muted:c.muted });
    };
    if (!party.endpoint.beforeReady) return admit();
    // Session format alone does not authorize the microphone. A failed or
    // delayed publication must not send media or wait for a nonexistent device.
    void party.endpoint.beforeReady().then(admit).catch(() => {
      if (this.call === c && c.owner === party) this.shutdown(c);
    });
  }
  private cut(c: Call) {
    c.items.clear();
    deliver(c.owner, {type:'cut', out:++c.out});
  }
  private event(c: Call, v: Record<string,unknown>) {
    if (v.operationId !== c.id) return;
    if (!this.usable(c) || v.sessionId !== c.route.target.sessionId) return this.shutdown(c);
    if (v.type === 'session_ready') {
      const format = v.inputFormat as Record<string,unknown>;
      const t = c.route.target;
      if (c.rate || v.model !== t.model || v.requestedProfileId !== t.profileId ||
          typeof v.profileId !== 'string' || !v.profileId ||
          v.accountScope !== t.accountScope || v.isolated !== false || v.continuousAudio !== false || format.encoding !== 'pcm16' ||
          format.channels !== 1 || typeof format.sampleRateHz !== 'number' || ![16000,24000,48000].includes(format.sampleRateHz)) fail();
      c.rate = format.sampleRateHz;
      this.ready(c);
    } else if (realtimeFailureEvent(v)) this.shutdown(c, false, realtimeAccountIssue(v));
    else if (v.type === 'closed') this.shutdown(c);
    else if (!c.admitted) return;
    else if (v.type === 'interrupted') this.cut(c);
    else if (v.type === 'audio_delta') {
      if (!c.rate || v.encoding !== 'pcm16' || v.channels !== 1 || !Number.isInteger(v.sampleRateHz) ||
          Number(v.sampleRateHz) < 8000 || Number(v.sampleRateHz) > 48000 ||
          typeof v.audioBase64 !== 'string' || v.audioBase64.length > 524288) fail();
      const pcm = Buffer.from(v.audioBase64, 'base64');
      if (!pcm.length || pcm.length % 2 || pcm.toString('base64') !== v.audioBase64) fail();
      if (typeof v.itemId === 'string') { if (c.items.size >= 128) fail(); c.items.add(v.itemId); }
      for (let i=0; i<pcm.length; i+=16000) {
        deliver(c.owner,{ type:'audio', out:c.out, rate:v.sampleRateHz, pcm:pcm.subarray(i,i+16000).toString('base64') });
      }
    } else if (v.type === 'turn_completed') deliver(c.owner,{ type:'done', out:c.out });
  }
  private check(c: Call) {
    if (this.call !== c) return;
    if (!this.usable(c) || (!c.rate && this.now()-c.started>20000)) return this.shutdown(c);
    if (c.pending && (!valid(c.pending.party.endpoint) || this.now()>=c.pending.deadline)) {
      const withdrawn = c.pending.party;
      c.pending = undefined;
      const expired = c.expiredTakes ??= new Map<string, number>();
      for (const [key, deadline] of expired) if (deadline <= this.now()) expired.delete(key);
      if (expired.size >= 64) expired.delete(expired.keys().next().value!);
      expired.set(takeKey(withdrawn.endpoint, withdrawn.ticket), this.now()+60000);
      try { deliver(withdrawn,{type:'closed'}); } catch { /* applicant disconnected */ }
      try { deliver(c.owner,{type:'withdrawn'}); } catch { this.shutdown(c); }
    }
  }
  private cancelOpening() {
    const pending = this.opening;
    this.opening = undefined;
    pending?.cancel.abort();
  }
  invalidate() {
    this.cancelOpening();
    this.offers.clear();
    if (this.call) this.shutdown(this.call);
  }
  close(connection: string, session?: string) {
    const belongs = (e: LiveEndpoint) => e.connection===connection && (!session || session===e.session);
    if (this.opening && belongs(this.opening.endpoint)) this.cancelOpening();
    for (const [key, offer] of this.offers) if (belongs(offer.endpoint)) this.offers.delete(key);
    const c=this.call;
    if (!c) return;
    if (belongs(c.owner.endpoint)) this.shutdown(c);
    else if (c.pending && belongs(c.pending.party.endpoint)) {
      c.pending=undefined; deliver(c.owner,{type:'withdrawn'});
    }
  }
  private shutdown(c: Call, receipt = false, reasonCode?: AudioAccountIssue) {
    if (this.call !== c) return;
    this.call=undefined;
    this.offers.clear();
    clearInterval(c.timer);
    const request=this.seats.hangup(c.lease);
    // No endpoint can open input/output before ready. After that boundary
    // neither loss of a transport nor lease expiry proves the device stopped.
    if (request && !receipt && c.admitted) this.awaiting = {party:c.owner,lease:c.lease,request};
    else if (request) this.seats.released(c.lease,request,{captureClosed:true,playbackClosed:true},false);
    try { c.off(); } catch { /* disconnected */ }
    try { c.route.runtime.stopRealtimeAudio(); } catch { /* disconnected */ }
    try { deliver(c.owner, reasonCode ? {type:'closed',reasonCode} : {type:'closed'}); } catch { /* disconnected */ }
    if (c.pending) try { deliver(c.pending.party,{type:'closed'}); } catch { /* disconnected */ }
  }
}

function toRate(pcm: Buffer, rate: number) {
  if (rate === 16000) return pcm;
  const frames = pcm.length / 2;
  const bytes = Buffer.alloc(Math.floor(frames * rate / 16000) * 2);
  for (let i=0; i<bytes.length/2; i++) {
    const index = i*16000/rate;
    const a=Math.floor(index), fraction=index-a;
    bytes.writeInt16LE(Math.round(pcm.readInt16LE(a*2)*(1-fraction) +
      pcm.readInt16LE(Math.min(frames-1,a+1)*2)*fraction),i*2);
  }
  return bytes;
}
