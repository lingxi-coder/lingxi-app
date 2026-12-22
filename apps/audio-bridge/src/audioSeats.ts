/** In-process authority for a single bridge shard. The caller supplies authenticated,
 * call-scoped endpoint identities. A timeout mutes the route, never proves release. */
export type Endpoint = Readonly<{ uid: string; device: string; call: string }>;
export type Lease = Readonly<Endpoint & { generation: number }>;
interface Seat {
  owner: Lease;
  capture: AbortController;
  muted: boolean;
  expiresAt: number;
  release?: { request: number; target?: Endpoint; expired: boolean };
}

export class AudioSeats {
  private readonly seats = new Map<string, Seat>();
  /** Active and fenced leases stay occupied until both shutdown receipts arrive. */
  get occupied(): number {
    return this.seats.size;
  }
  private sequence = 0;
  private readonly now: () => number;
  private readonly lifetime: number;
  constructor(now: () => number = () => performance.now(), lifetime = 15_000) {
    if (!(lifetime > 0 && Number.isFinite(lifetime))) throw new Error('invalid heartbeat timeout');
    this.now = now;
    this.lifetime = lifetime;
  }
  private acquire(endpoint: Endpoint, muted: boolean) {
    const owner = Object.freeze({ ...endpoint, generation: ++this.sequence });
    this.seats.set(owner.uid, { owner, muted, capture: new AbortController(), expiresAt: this.now() + this.lifetime });
    return owner;
  }
  /** Called after the target has negotiated its transport silently. */
  join(endpoint: Endpoint, connected: boolean): Lease | undefined {
    if (!connected || this.seats.has(endpoint.uid)) return;
    return this.acquire(endpoint, false);
  }
  private seat(owner: Lease) {
    const seat = this.seats.get(owner.uid);
    if (!seat || owner !== seat.owner) return;
    // A normal hangup is already fenced. Its receipt may arrive after the
    // heartbeat boundary and must still release that exact request.
    if (this.now() >= seat.expiresAt && (!seat.release || seat.release.target)) {
      // An in-flight transfer cannot be completed after losing the old device.
      seat.release = { request: ++this.sequence, expired: true };
      seat.capture.abort();
    }
    return seat;
  }
  status(owner: Lease) {
    const seat = this.seat(owner);
    if (!seat) return 'inactive';
    return seat.release?.expired ? 'unconfirmed' : seat.release ? 'releasing' : seat.muted ? 'muted' : 'active';
  }
  /** Snapshot the current capture interval. Even a mute followed by
   * unmute must not re-enable buffered audio from the previous interval. */
  capture(owner: Lease, call: string): AbortSignal | undefined {
    if (owner.call !== call) return;
    const seat = this.seat(owner);
    if (seat && !seat.release && !seat.muted) return seat.capture.signal;
  }
  heartbeat(owner: Lease) {
    const seat = this.seat(owner);
    if (seat && !seat.release) seat.expiresAt = this.now() + this.lifetime;
  }
  mute(owner: Lease, muted: boolean) {
    const seat = this.seat(owner);
    if (!seat || seat.release || seat.muted === muted) return;
    seat.muted = muted;
    if (muted) seat.capture.abort();
    else seat.capture = new AbortController();
  }
  transfer(owner: Lease, target: Endpoint, connected: boolean) {
    const seat = this.seat(owner);
    if (
      !connected ||
      !seat ||
      seat.release ||
      target.uid !== owner.uid ||
      target.call !== owner.call ||
      target.device === owner.device
    )
      return;
    seat.release = { request: ++this.sequence, target: { ...target }, expired: false };
    seat.capture.abort();
    return seat.release.request;
  }
  hangup(owner: Lease) {
    const seat = this.seat(owner);
    if (!seat) return;
    if (!seat.release || seat.release.target) seat.release = { request: ++this.sequence, expired: false };
    seat.capture.abort();
    return seat.release.request;
  }
  /** Only the transport owning the previous lease can submit this receipt. */
  released(
    owner: Lease,
    request: number,
    receipt: { captureClosed: boolean; playbackClosed: boolean },
    targetReady: boolean,
  ) {
    const seat = this.seat(owner);
    if (
      !seat?.release ||
      seat.release.request !== request ||
      receipt.captureClosed !== true ||
      receipt.playbackClosed !== true
    )
      return;
    this.seats.delete(owner.uid);
    const target = seat.release.target;
    return target && targetReady && !seat.release.expired ? this.acquire(target, seat.muted) : undefined;
  }
}
