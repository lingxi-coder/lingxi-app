import type { AudioSeats, Lease } from './audioSeats.js';

/** Trusted bridge-side state only. Member keys identify membership incarnations,
 * not reusable display names. No client supplies roles, timestamps or recipients.
 * The adapter must invalidate the snapshot on subscription loss. */
export interface Authority {
  participant(member: string): boolean;
  canInvite(member: string, bot: string): boolean;
  canManage(member: string, bot: string): boolean;
  /** Includes processor, purpose, Bot host and policy revisions. */
  destination(bot: string): string | undefined;
}

type Invitation = {
  by: string;
  destination: string;
  version: number;
  text: Set<string>;
  raw: Map<string, number>;
  rawEpoch: number;
  abort: AbortController;
};
export interface Delivery {
  transcribe(pcm: Int16Array, signal: AbortSignal): Promise<string>;
  decide(bot: string, text: string, signal: AbortSignal): Promise<void>;
  original(bot: string, pcm: Int16Array, signal: AbortSignal): void;
}

const MAX_RAW_MS = 60_000;
const MAX_SEGMENT_MS = 20_000;
export class CallConsent {
  private members = new Set<string>();
  private bots = new Map<string, Invitation>();
  private epoch = 0;
  private last = new WeakMap<Lease, number>();
  private readonly call: string;
  private readonly seats: AudioSeats;
  private readonly policy: Authority;
  private readonly now: () => number;
  private closed = false;
  constructor(call: string, seats: AudioSeats, policy: Authority, now: () => number = () => performance.now()) {
    this.call = call;
    this.seats = seats;
    this.policy = policy;
    this.now = now;
  }

  /** Call on every membership, host or processing destination change. */
  reconcile(roster: readonly string[]) {
    if (this.closed) return;
    const changed = roster.length !== this.members.size || roster.some((member) => !this.members.has(member));
    if (
      new Set(roster).size !== roster.length ||
      !roster.length ||
      roster.some((member) => !this.policy.participant(member))
    ) {
      this.close();
      return;
    }
    this.members = new Set(roster);
    for (const [bot, invitation] of [...this.bots]) {
      const destination = this.policy.destination(bot);
      if (!destination || !this.policy.canInvite(invitation.by, bot)) this.drop(bot);
      else if (changed || destination !== invitation.destination) this.reset(bot, invitation.by, destination);
    }
  }
  private reset(bot: string, by: string, destination: string) {
    this.drop(bot);
    this.bots.set(bot, {
      by,
      destination,
      version: ++this.epoch,
      text: new Set(),
      raw: new Map(),
      rawEpoch: 0,
      abort: new AbortController(),
    });
  }
  private drop(bot: string) {
    const previous = this.bots.get(bot);
    this.bots.delete(bot);
    previous?.abort.abort();
  }
  close() {
    this.closed = true;
    for (const bot of this.bots.keys()) this.drop(bot);
    this.members.clear();
    this.last = new WeakMap();
  }
  invite(by: string, bot: string) {
    if (
      this.closed ||
      !this.members.has(by) ||
      !this.policy.participant(by) ||
      !this.policy.canInvite(by, bot) ||
      this.bots.has(bot)
    )
      return;
    const destination = this.policy.destination(bot);
    if (!destination) return;
    this.reset(bot, by, destination);
    return this.bots.get(bot)!.version;
  }
  remove(by: string, bot: string) {
    const invitation = this.bots.get(bot);
    if (!invitation || !this.policy.participant(by) || (invitation.by !== by && !this.policy.canManage(by, bot)))
      return false;
    this.drop(bot);
    return true;
  }
  private valid(bot: string, grant: Invitation, broadcastInvite?: (by: string) => boolean) {
    return (
      !this.closed &&
      this.bots.get(bot) === grant &&
      !grant.abort.signal.aborted &&
      this.members.size > 0 &&
      [...this.members].every((member) => this.policy.participant(member)) &&
      (broadcastInvite ? broadcastInvite(grant.by) : this.policy.canInvite(grant.by, bot)) &&
      this.policy.destination(bot) === grant.destination
    );
  }
  private allowed(bot: string, grant: Invitation) {
    return this.valid(bot, grant) && [...this.members].every((member) => grant.text.has(member));
  }
  private raw(grant: Invitation, now = this.now()) {
    return [...this.members].every((member) => (grant.raw.get(member) ?? -Infinity) > now);
  }
  /** This signal belongs to the exact grant, not a reusable Bot ID. Any
   * roster, destination, consent or authority change revokes queued audio. */
  playback(bot: string) {
    const grant = this.bots.get(bot);
    if (grant && this.allowed(bot, grant)) return grant.abort.signal;
  }
  rawDeadline(bot: string) {
    const grant = this.bots.get(bot);
    if (grant?.raw.size) return Math.min(...grant.raw.values());
  }
  status(bot: string) {
    const grant = this.bots.get(bot);
    if (!grant || !this.valid(bot, grant)) return;
    return this.summary(grant, this.now());
  }
  private summary(grant: Invitation, now: number) {
    const listening = [...this.members].every((member) => grant.text.has(member));
    return {
      version: grant.version,
      listening,
      raw: listening && this.raw(grant, now),
      agreed: grant.text.size,
      total: this.members.size,
    };
  }
  /** One synchronous state broadcast only. Capture, playback and control always
   * check the live authority independently of this presentation snapshot. */
  broadcast(bot: string, canInvite: (by: string) => boolean) {
    const grant = this.bots.get(bot);
    if (!grant || !this.valid(bot, grant, canInvite)) return;
    const now = this.now();
    const state = this.summary(grant, now);
    let rawAgreed = 0;
    for (const end of grant.raw.values()) if (end > now) rawAgreed++;
    return {
      listening: state.listening,
      memberStatus: (member: string) => {
        if (!this.members.has(member)) return;
        return {
          ...state,
          mine: grant.text.has(member),
          rawMine: (grant.raw.get(member) ?? -Infinity) > now,
          rawAgreed,
          canRemove: grant.by === member || this.policy.canManage(member, bot),
        };
      },
    };
  }
  consent(member: string, bot: string, version: number, grantType: 'text' | 'raw', approve: boolean, durationMs = 0) {
    const grant = this.bots.get(bot);
    if (!grant || grant.version !== version || !this.valid(bot, grant) || !this.members.has(member)) return false;
    if (grantType === 'text') {
      if (approve === true) grant.text.add(member);
      else this.reset(bot, grant.by, grant.destination);
      return true;
    }
    if (grantType !== 'raw' || !this.allowed(bot, grant)) return false;
    if (approve === true) {
      if (!Number.isSafeInteger(durationMs) || durationMs <= 0 || durationMs > MAX_RAW_MS) return false;
      grant.rawEpoch++;
      grant.raw.set(member, this.now() + durationMs);
    } else {
      grant.raw.clear();
      grant.version = ++this.epoch;
      const previous = grant.abort;
      grant.abort = new AbortController();
      previous.abort();
    }
    return true;
  }

  /** Call at speech onset, before accumulating any PCM. The return value
   * is a one-shot sink, unavailable when no Bot has unanimous consent.
   * Revocation also fences in-flight recognition and Decision callbacks. */
  begin(speaker: Lease, sequence: number) {
    const capture = this.seats.capture(speaker, this.call);
    if (
      !capture ||
      !this.members.has(speaker.uid) ||
      !Number.isSafeInteger(sequence) ||
      sequence <= (this.last.get(speaker) ?? 0)
    )
      return;
    this.last.set(speaker, sequence);
    const recipients = [...this.bots]
      .filter(([bot, grant]) => this.allowed(bot, grant))
      .map(([bot, grant]) => ({
        bot,
        grant,
        original: this.raw(grant) ? grant.rawEpoch : undefined,
        signal: AbortSignal.any([grant.abort.signal, capture]),
      }));
    if (!recipients.length) return;
    const start = this.now();
    let used = false;
    return async (pcm: Int16Array, delivery: Delivery) => {
      if (used) return;
      used = true;
      if (!pcm.length || pcm.length > 48 * MAX_SEGMENT_MS || this.now() - start > MAX_SEGMENT_MS) return;
      const live = (entry: (typeof recipients)[number]) =>
        !entry.signal.aborted &&
        this.seats.capture(speaker, this.call) === capture &&
        this.allowed(entry.bot, entry.grant);
      const targets = recipients.filter(live);
      if (!targets.length) return;
      const timeout = AbortSignal.timeout(MAX_SEGMENT_MS);
      const stop = new AbortController();
      const check = () => {
        if (targets.every((entry) => !live(entry))) stop.abort();
      };
      for (const entry of targets) entry.signal.addEventListener('abort', check, { once: true });
      try {
        for (const entry of targets) {
          if (entry.original === entry.grant.rawEpoch && live(entry) && this.raw(entry.grant)) {
            // Synchronous consumption only. Never share a writable buffer with ASR.
            const copy = pcm.slice();
            try {
              delivery.original(entry.bot, copy, entry.signal);
            } finally {
              copy.fill(0);
            }
          }
        }
        if (!targets.some(live)) return;
        const text = await delivery.transcribe(pcm, AbortSignal.any([stop.signal, timeout]));
        if (!text.trim() || timeout.aborted || stop.signal.aborted) return;
        await Promise.allSettled(
          targets.map(async (entry) => {
            if (live(entry)) await delivery.decide(entry.bot, text, AbortSignal.any([entry.signal, timeout]));
          }),
        );
      } catch {
        // Provider errors can quote the input. Do not forward them to host logs.
        return;
      } finally {
        for (const entry of targets) entry.signal.removeEventListener('abort', check);
      }
    };
  }
}
