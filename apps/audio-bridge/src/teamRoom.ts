import { randomUUID } from 'node:crypto';
import { AudioSeats, type Lease } from './audioSeats.js';
import { CallConsent } from './consent.js';
import { callRound } from './replyRound.mjs';
import { callBid } from '../../electron/src/main/teams/callReply.js';
import { samples, type RoomMedia } from './livekitRoom.js';

import type { Member, RoomHost } from './roomContracts.js';
export type { Member, RoomHost, RoomConversation } from './roomContracts.js';
export type RoomControl =
  | { action: 'invite' | 'remove'; bot: string }
  | { action: 'consent'; bot: string; version: number; scope: 'text' | 'raw'; allow: boolean }
  | { action: 'mute'; muted: boolean }
  | { action: 'interrupt' | 'beat' | 'stop' };
export interface Listener {
  state(value: ReturnType<TeamRoom['view']>): void;
  close(): void;
}

type Speech = { bot: string; pcm: Int16Array; grant: AbortSignal };
type Utterance = { deliver: ReturnType<CallConsent['begin']>; frames: Int16Array[]; silence: number };
type Seat = { who: Member; lease: Lease; listener: Listener; seq: number; turn?: Utterance };
function wipe(turn?: Utterance) {
  if (turn) for (const pcm of turn.frames) pcm.fill(0);
}
function clearInput(m: Seat) {
  wipe(m.turn);
  m.turn = undefined;
}
function denied(): never {
  throw new Error('CALL_NOT_ADMITTED');
}

/** One authorized team conversation. Volatile state belongs to a single room
 * owner, with LiveKit delivering media and no transcript store. */
export class TeamRoom {
  private readonly consent: CallConsent;
  private readonly members = new Map<string, Seat>();
  private readonly invited = new Set<string>();
  private readonly previous = new Map<string, number>();
  private readonly lastCommands = new Map<Lease, { at: number; count: number }>();
  private revision = 0;
  private replies = new AbortController();
  private speech?: Speech;
  private pendingSpeech: Speech[] = [];
  private closed = false;
  private playing = false;
  private inFlight = 0;
  private readonly rawUntil = new Map<string, number>();
  private readonly receipts = new Map<Lease, number>();
  constructor(
    readonly id: string,
    private readonly host: RoomHost,
    private readonly seats: AudioSeats,
    private readonly media: RoomMedia,
    private readonly now = () => performance.now(),
    private readonly wall = () => Date.now(),
  ) {
    this.consent = new CallConsent(
      id,
      seats,
      {
        participant: (uid) => this.members.has(uid) && host.participant(uid),
        canInvite: (uid, bot) => this.members.has(uid) && this.allowedAudience(bot),
        canManage: (uid, bot) => host.canManage(uid, bot),
        destination: (bot) => host.destination(bot),
      },
      now,
    );
  }
  private allowedAudience(bot: string) {
    return this.members.size > 0 && [...this.members.keys()].every((uid) => this.host.canInvite(uid, bot));
  }
  private snapshot() {
    const members = [...this.members.values()].map((m) => ({
      uid: m.who.uid,
      name: m.who.displayName,
      muted: this.seats.status(m.lease) === 'muted',
    }));
    const bots = this.host.bots().map(({ sharedBotId: id, name }) => {
      const eligible = new Set<string>();
      for (const { uid } of members) if (this.host.canInvite(uid, id)) eligible.add(uid);
      const invite = members.length > 0 && eligible.size === members.length;
      const consent = this.consent.broadcast(id, (by) => invite && this.members.has(by));
      return { id, name, eligible, invite, consent };
    });
    return { members, bots };
  }
  private memberView(member: string, snapshot: ReturnType<TeamRoom['snapshot']>) {
    return {
      revision: this.revision,
      members: snapshot.members.map(({ uid, name, muted }) => ({ name, me: uid === member, muted })),
      bots: snapshot.bots
        .filter(({ eligible, id }) => eligible.has(member) || this.host.canManage(member, id))
        .map(({ id, name, invite, consent }) => ({
          id,
          name,
          invite,
          consent: consent?.memberStatus(member),
          rawAvailable: !!this.host.original,
          speaking: this.speech?.bot === id,
        })),
    };
  }
  view(member: string) {
    return this.memberView(member, this.snapshot());
  }
  private update() {
    const revision = ++this.revision;
    const snapshot = this.snapshot();
    this.media.listen(!this.closed && snapshot.bots.some(({ id, consent }) => this.invited.has(id) && consent?.listening));
    for (const m of this.members.values()) {
      // A listener can synchronously leave, change consent or reconcile a policy
      // update. The nested broadcast then owns the remaining deliveries.
      if (this.closed || revision !== this.revision) return;
      m.listener.state(this.memberView(m.who.uid, snapshot));
    }
  }
  private cut() {
    this.media.cut();
    this.replies.abort();
    this.replies = new AbortController();
    this.speech?.pcm.fill(0);
    for (const reply of this.pendingSpeech) reply.pcm.fill(0);
    this.pendingSpeech = [];
    this.speech = undefined;
  }
  private reset() {
    this.media.listen(false);
    this.cut();
    for (const m of this.members.values()) clearInput(m);
  }
  /** Called from the membership, Bot host and settings subscriptions. */
  reconcile() {
    if (this.closed) return;
    this.reset();
    for (const member of [...this.members.values()]) {
      if (!this.host.current(member.who)) this.drop(member);
    }
    if (!this.members.size) {
      this.close();
      return;
    }
    this.consent.reconcile([...this.members.keys()]);
    for (const bot of this.rawUntil.keys()) {
      if (!this.consent.rawDeadline(bot)) this.rawUntil.delete(bot);
    }
    for (const bot of this.invited)
      if (!this.consent.status(bot)) {
        this.invited.delete(bot);
        this.rawUntil.delete(bot);
      }
    this.update();
  }
  join(identity: Member, listener: Listener) {
    let who = { ...identity };
    if (
      this.closed ||
      this.members.size >= 32 ||
      this.members.has(who.uid) ||
      !this.host.current(who) ||
      !this.host.participant(who.uid)
    )
      denied();
    let lease = this.seats.join({ uid: who.uid, call: this.id, device: who.device }, true) ?? denied();
    const m: Seat = { who, lease, listener, seq: 0 };
    this.members.set(who.uid, m);
    this.reconcile();
    const live = () =>
      !this.closed &&
      this.members.get(who.uid) === m &&
      this.host.current(who) &&
      ['active', 'muted'].includes(this.seats.status(lease));
    return {
      // Only the room owner can invoke this, after both stop receipts.
      // Swap the transport in place so even a solo room keeps its identity.
      move: (next: Member, listener: Listener) => {
        if (
          !live() ||
          next.uid !== who.uid ||
          next.generation !== who.generation ||
          !this.host.current(next) ||
          next.device === who.device
        )
          denied();
        const request =
          this.seats.transfer(lease, { uid: who.uid, call: this.id, device: next.device }, true) ?? denied();
        const moved =
          this.seats.released(lease, request, { captureClosed: true, playbackClosed: true }, true) ?? denied();
        this.lastCommands.delete(lease);
        m.lease = lease = moved;
        m.who = who = { ...next };
        m.listener = listener;
        m.seq = 0;
        // A new microphone always needs a new original-audio grant.
        for (const bot of this.rawUntil.keys()) {
          const grant = this.consent.status(bot);
          if (grant) this.consent.consent(who.uid, bot, grant.version, 'raw', false);
        }
        this.rawUntil.clear();
        this.reconcile();
        return this.seats.status(lease) === 'muted';
      },
      control: (body: RoomControl) => {
        if (!live()) denied();
        const budget = this.lastCommands.get(lease) ?? { at: this.now(), count: 0 };
        if (this.now() - budget.at >= 1000) {
          budget.at = this.now();
          budget.count = 0;
        }
        this.lastCommands.set(lease, budget);
        if (++budget.count > 25) {
          this.leave(m);
          return;
        }
        this.control(m, body);
      },
      input: (pcm: Int16Array) => {
        if (!live() || !this.seats.capture(lease, this.id) || pcm.length !== samples) return;
        m.seq++;
        this.collect(m, pcm);
      },
      disconnect: () => this.leave(m),
      released: (captureClosed: boolean, playbackClosed: boolean) => {
        const request = this.receipts.get(lease);
        if (request === undefined || captureClosed !== true || playbackClosed !== true) return false;
        this.seats.released(lease, request, { captureClosed, playbackClosed }, false);
        return this.receipts.delete(lease);
      },
    };
  }
  private control(m: Seat, msg: RoomControl) {
    const uid = m.who.uid;
    switch (msg.action) {
      case 'beat':
        this.seats.heartbeat(m.lease);
        return;
      case 'stop':
        this.leave(m);
        return;
      case 'interrupt':
        this.reset();
        this.update();
        return;
      case 'mute':
        if (typeof msg.muted !== 'boolean') denied();
        if ((this.seats.status(m.lease) === 'muted') === msg.muted) return;
        this.seats.mute(m.lease, msg.muted);
        if (msg.muted) {
          clearInput(m);
        }
        this.update();
        return;
      case 'invite':
        if (!this.host.bots().some((b) => b.sharedBotId === msg.bot) || !this.consent.invite(uid, msg.bot)) denied();
        this.invited.add(msg.bot);
        break;
      case 'remove':
        if (!this.consent.remove(uid, msg.bot)) denied();
        this.invited.delete(msg.bot);
        this.rawUntil.delete(msg.bot);
        break;
      case 'consent': {
        if (
          typeof msg.allow !== 'boolean' ||
          (msg.scope === 'raw' && !this.host.original) ||
          !this.consent.consent(uid, msg.bot, msg.version, msg.scope, msg.allow, 60000)
        )
          denied();
        if (msg.scope === 'raw' && msg.allow) {
          this.rawUntil.set(msg.bot, this.consent.rawDeadline(msg.bot)!);
        } else if (!msg.allow) this.rawUntil.delete(msg.bot);
        break;
      }
      default:
        denied();
    }
    this.reset();
    this.update();
  }
  private drop(m: Seat) {
    this.members.delete(m.who.uid);
    this.lastCommands.delete(m.lease);
    const request = this.seats.hangup(m.lease);
    if (request !== undefined) this.receipts.set(m.lease, request);
    clearInput(m);
    m.listener.close();
  }
  private leave(m: Seat) {
    if (this.members.get(m.who.uid) !== m) return;
    this.drop(m);
    this.reconcile();
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.consent.close();
    this.reset();
    for (const m of [...this.members.values()]) this.drop(m);
    void this.media.close().catch(() => {});
  }
  private collect(m: Seat, frame: Int16Array) {
    let energy = 0;
    for (const value of frame) energy += value * value;
    const voiced = energy > samples * 600 * 600;
    if (voiced && !m.turn) {
      this.cut();
      m.turn = { deliver: this.consent.begin(m.lease, m.seq), frames: [], silence: 0 };
      this.update();
    }
    const turn = m.turn;
    if (!turn) return;
    if (turn.deliver) turn.frames.push(frame.slice());
    turn.silence = voiced ? 0 : turn.silence + 1;
    if (turn.silence < 18 && turn.frames.length < 750) return;
    m.turn = undefined;
    if (turn.deliver && turn.frames.length >= 21 && this.inFlight < 4) {
      this.inFlight++;
      const lifetime = new AbortController();
      void this.reply(m, turn, lifetime.signal)
        .catch(() => {})
        .finally(() => {
          lifetime.abort();
          this.inFlight--;
        });
    } else wipe(turn);
  }
  private async reply(m: Seat, turn: Utterance, lifetime: AbortSignal) {
    const pcm = new Int16Array(turn.frames.length * samples);
    turn.frames.forEach((frame, i) => pcm.set(frame, i * samples));
    wipe(turn);
    const signal = AbortSignal.any([lifetime, this.replies.signal, AbortSignal.timeout(45000)]);
    const id = randomUUID();
    const eligible = (bot: string) =>
      this.allowedAudience(bot) &&
      !this.closed &&
      !signal.aborted &&
      this.host.current(m.who) &&
      this.consent.status(bot)?.listening === true &&
      this.host.candidate(bot, m.who)?.eligible === true;
    let round: ReturnType<typeof callRound> | undefined;
    let admitted: Promise<ReadonlySet<string>> | undefined;
    let transcript = '';
    const host = this.host;
    try {
      await turn.deliver!(pcm, {
        original: (bot, copy, stop) => {
          if (eligible(bot) && this.consent.status(bot)?.raw)
            host.original?.(bot, copy, AbortSignal.any([stop, signal]));
        },
        transcribe: async (data, stop) => {
          const text = await host.transcribe(data, AbortSignal.any([signal, stop]));
          if (signal.aborted || stop.aborted || !text.trim() || text.length > 8192) return '';
          transcript = text;
          round = callRound({
            conversation: host.conversation(),
            bots: host.addressees(),
            text,
            utteranceId: id,
            mentionsPeople: host.mentionsPerson(text),
            eligible,
          });
          return text;
        },
        decide: async (bot, text, stop) => {
          const target = round?.candidates.find((entry: { id: string }) => entry.id === bot);
          const config = host.candidate(bot, m.who);
          const identity = host.bots().find((b) => b.sharedBotId === bot);
          if (!target || !config || !identity || !eligible(bot)) return;
          if (host.mayBidMany && round) {
            // Only this utterance shares committed reads. A single Bot's
            // revocation must not cancel the remaining candidates' checks.
            admitted ??= host.mayBidMany(
              round.candidates.map((entry: { id: string }) => entry.id),
              m.who,
              signal,
              Array.from(this.members.values(), (seat) => seat.who),
            );
            if (!(await admitted).has(bot)) return;
          } else {
            const audience = Array.from(this.members.values(), (seat) => seat.who);
            if (!(await host.mayBid(bot, m.who, AbortSignal.any([signal, stop]), audience))) return;
          }
          if (stop.aborted || !eligible(bot)) return;
          const bid =
            'decide' in config
              ? await config.decide(
                  {
                    id,
                    bot: identity,
                    member: m.who,
                    text,
                    addressed: target.addressed,
                    kind: host.conversation().kind,
                    lastReplyAt: this.previous.get(bot),
                    at: this.wall(),
                  },
                  signal,
                )
              : await callBid(
                  {
                    ...config,
                    bot: identity,
                    conversation: host.conversation(),
                    addressed: target.addressed,
                    lastReplyAt: this.previous.get(bot),
                  },
                  m.who,
                  text,
                  this.wall(),
                  AbortSignal.any([signal, stop]),
                );
          if (eligible(bot) && bid && !stop.aborted) round?.submit(bot, bid);
        },
      });
    } finally {
      pcm.fill(0);
    }
    for (const winner of round?.settle() ?? []) {
      const bot = winner.id;
      const audience = Array.from(this.members.values(), (seat) => seat.who);
      if (signal.aborted) break;
      let audio: Int16Array;
      try {
        if (!eligible(bot) || !(await host.permit(bot, m.who, id, winner.hold, signal, audience)) || !eligible(bot))
          continue;
        audio = await host.speak(bot, transcript, signal);
      } catch {
        // A declined proposal or failed voice belongs to one winner only.
        // Never log provider errors that may contain the transcript.
        continue;
      }
      if (!eligible(bot) || !audio.length || audio.length > 48000 * 30) {
        audio.fill(0);
        continue;
      }
      const grant = this.consent.playback(bot);
      if (!grant) {
        audio.fill(0);
        continue;
      }
      const item = { bot, pcm: audio, grant };
      if (this.speech) this.pendingSpeech.push(item);
      else this.speech = item;
      this.previous.set(bot, this.wall());
      void this.publish();
      this.update();
    }
  }
  async tick() {
    if (this.closed || !this.members.size) return;
    for (const m of [...this.members.values()]) {
      if (!this.host.current(m.who) || !['active', 'muted'].includes(this.seats.status(m.lease))) this.leave(m);
    }
    for (const [bot, until] of this.rawUntil)
      if (this.now() >= until) {
        this.rawUntil.delete(bot);
        const version = this.consent.status(bot)?.version;
        const first = this.members.keys().next().value;
        if (first && version) this.consent.consent(first, bot, version, 'raw', false);
        this.reset();
        this.update();
      }
  }

  private async publish() {
    if (this.playing || this.closed) return;
    this.playing = true;
    try {
      while (this.speech && !this.closed) {
        const item = this.speech;
        try {
          if (!item.grant.aborted) await this.media.play(item.pcm, item.grant);
        } finally {
          item.pcm.fill(0);
          if (this.speech === item) {
            this.speech = this.pendingSpeech.shift();
            this.update();
          }
        }
      }
    } catch {
      this.close();
    } finally {
      this.playing = false;
    }
  }
}
