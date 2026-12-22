import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { AudioSeats } from './audioSeats.js';
import { LiveKitRoom, type LiveKitConfig, type SeatMedia } from './livekitRoom.js';
import { TeamRoom, type RoomHost, type Member, type RoomControl, type Listener } from './teamRoom.js';
import type { Server } from 'node:http';

const { WebSocketServer } = createRequire(new URL('../../../packages/bridge-client/package.json', import.meta.url))(
  'ws',
);
interface Admission extends Member {
  teamId: string;
  conversationId: string;
  channelGeneration?: number;
}
interface Options {
  livekit: LiveKitConfig;
  path: string;
  origins: readonly string[];
  redeem(ticket: string): Promise<Admission>;
  reserve(member: Admission): Promise<() => Promise<void>>;
  watch(scope: Admission, changed: () => void, lost: () => void): Promise<{ host: RoomHost; close(): void }>;
}
interface BridgeRoom {
  room: TeamRoom;
  media: LiveKitRoom;
  count: number;
  release(): void;
}
type Session = ReturnType<TeamRoom['join']>;
interface Pending {
  next: Admission;
  platform: string;
  listener: Listener;
  waiting(): boolean;
  cancel(): void;
  ready(room: BridgeRoom, session: Session, release: () => Promise<void>, muted: boolean): void;
}
interface Owner {
  who: Admission;
  offer(target: Pending): () => void;
}
interface Socket {
  readyState: number;
  bufferedAmount: number;
  on(event: 'message', cb: (data: Buffer, binary: boolean) => void): void;
  on(event: 'close' | 'error', cb: () => void): void;
  send(data: string): void;
  close(code?: number): void;
  terminate(): void;
}

// Retry only the same idempotent reservation release. Losing the connection
// after activation still requires explicit capture AND playback receipts.
async function releaseSeat(release: () => Promise<void>) {
  for (const delay of [0, 100, 400]) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    try {
      await release();
      return;
    } catch (error) {
      if (delay === 400) throw error;
    }
  }
}

/** An operator-owned room shard. TLS and origin allowlisting are mandatory
 * outside a local test. Session tickets are consumed once, in the first frame. */
export function installTeamBridge(server: Server, options: Options) {
  const seats = new AudioSeats();
  const owners = new Map<string, Owner>();
  const rooms = new Map<string, Promise<BridgeRoom>>();
  const sockets = new Set<Socket>();
  // Only unactivated reservations may be recovered without device receipts.
  // Keep the original proof-bound operation, never the room or its transport.
  const unused = new Map<string, () => Promise<void>>();
  function returnUnused(uid: string, release: () => Promise<void>) {
    let inFlight: Promise<void> | undefined;
    const retry = (): Promise<void> => {
      if (unused.get(uid) !== retry) return Promise.resolve();
      return (inFlight ??= releaseSeat(release)
        .then(() => {
          if (unused.get(uid) === retry) unused.delete(uid);
        })
        .finally(() => {
          inFlight = undefined;
        }));
    };
    unused.set(uid, retry);
    return retry;
  }
  const settling = new Set<Promise<unknown>>();
  function track(task: Promise<unknown>) {
    settling.add(task);
    const done = () => settling.delete(task);
    void task.then(done, done);
  }
  // Short-lived return path for an endpoint whose transport failed. It
  // grants no room admission and cannot resume capture or read any audio.
  const receipts = new Map<string, () => Promise<void>>();
  let disposed = false;
  const wss = new WebSocketServer({
    server,
    path: options.path,
    perMessageDeflate: false,
    maxPayload: 4096,
    verifyClient: ({ origin }: { origin: string }) => !!origin && options.origins.includes(origin),
  });
  function getRoom(scope: Admission) {
    const key = JSON.stringify([scope.teamId, scope.conversationId]);
    const existing = rooms.get(key);
    if (existing) return existing;
    const opening = (async () => {
      let room: TeamRoom | undefined;
      let lost = false;
      const feed = await options.watch(
        scope,
        () => room?.reconcile(),
        () => {
          lost = true;
          room?.close();
        },
      );
      if (disposed || lost) {
        feed.close();
        throw Error('Call denied');
      }
      try {
        const id = randomUUID();
        const media = await LiveKitRoom.open(options.livekit, id, () => {
          lost = true;
          room?.close();
        });
        if (lost || disposed) {
          await media.close();
          throw Error('Call ended');
        }
        room = new TeamRoom(id, feed.host, seats, media);
        const timer = setInterval(() => {
          void room!.tick().catch(() => room!.close());
        }, 250);
        timer.unref();
        return {
          room,
          media,
          count: 0,
          release() {
            if (rooms.get(key) !== opening) return;
            clearInterval(timer);
            room!.close();
            track(media.close());
            feed.close();
            if (rooms.get(key) === opening) rooms.delete(key);
          },
        };
      } catch (error) {
        feed.close();
        throw error;
      }
    })();
    rooms.set(key, opening);
    void opening.catch(() => {
      if (rooms.get(key) === opening) rooms.delete(key);
    });
    return opening;
  }
  wss.on('connection', (socket: Socket) => {
    if (disposed) {
      socket.terminate();
      return;
    }
    sockets.add(socket);
    let session: Session | undefined, bridge: BridgeRoom | undefined;
    let media: SeatMedia | undefined;
    let enabled = false;
    let confirming = false;
    let opened = false,
      admitting = false,
      closing = false,
      ended = false;
    let mine: Owner | undefined;
    let pending: { target: Pending; request: string; until: number; accepted: boolean } | undefined;
    let withdraw: (() => void) | undefined, propose: (() => void) | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const forget = () => {
      clearTimeout(timeout);
      const old = pending;
      pending = undefined;
      old?.target.cancel();
      if (mine && owners.get(mine.who.uid) === mine) owners.delete(mine.who.uid);
    };
    let admittedUid: string;
    let cancelled: (() => Promise<void>) | undefined;
    const cancelAdmission = () => {
      if (!cancelled) {
        if (opened || !release) throw Error('Invalid admission state');
        // Before activation there is no device capture. Retire the local
        // lease once, then retry only the persistent reservation.
        session?.released(true, true);
        cancelled = returnUnused(admittedUid, release);
      }
      return cancelled();
    };
    let finishing: Promise<void> | undefined;
    const proof = randomUUID();
    const finalize = async () => {
      await media?.close();
      if (!session || !closing || !release) return Promise.reject(new Error('No close request'));
      const endpoint = session;
      if (
        !disposed &&
        !ended &&
        bridge &&
        pending?.accepted &&
        performance.now() < pending.until &&
        pending.target.waiting()
      ) {
        const { target } = pending;
        try {
          const muted = endpoint.move(target.next, target.listener);
          const transferred = release;
          const current = bridge;
          pending = undefined;
          forget();
          session = undefined;
          release = undefined;
          bridge = undefined;
          target.ready(current, endpoint, transferred, muted);
          return;
        } catch {
          if (!release) return Promise.reject(Error('Transfer failed'));
          endpoint.disconnect();
        }
      }
      forget();
      endpoint.disconnect();
      if (!release) return Promise.reject(Error('Seat already moved'));
      if (!opened) return cancelAdmission();
      await releaseSeat(release);
      if (!endpoint.released(true, true)) throw Error('No receipt');
    };
    // Duplicated receipts and a replacement control channel can race the
    // server-side revocation. Share the whole operation, including SFU removal.
    const finish = () =>
      (finishing ??= finalize().catch((error) => {
        finishing = undefined;
        throw error;
      }));
    let release: (() => Promise<void>) | undefined;
    let expire = setTimeout(() => socket.terminate(), 10000);
    const limit = setTimeout(() => session?.disconnect(), 1800000);
    const controls = (value: unknown) => {
      if (socket.readyState !== 1) return;
      if (socket.bufferedAmount > 192000) {
        socket.terminate();
        return;
      }
      socket.send(JSON.stringify(value));
    };
    const cleanup = () => {
      if (ended) return;
      ended = true;
      clearTimeout(expire);
      clearTimeout(limit);
      sockets.delete(socket);
      if (media) track(media.close());
      withdraw?.();
      forget();
      session?.disconnect();
      if (bridge && --bridge.count === 0) bridge.release();
      // The client cannot start capture before the server acknowledges
      // activation. A cancelled join must release both reservations.
      if (!opened && release) track(cancelAdmission());
      if (!disposed && mine) {
        receipts.set(proof, cancelled ?? (() => finishing ?? finish()));
        // Do not retain a completed room to replay an acknowledgement.
        void finishing?.then(
          () => {
            if (receipts.has(proof)) receipts.set(proof, async () => {});
          },
          () => {},
        );
        // Forget the recovery capability, never infer a release from expiry.
        setTimeout(() => receipts.delete(proof), 120000).unref();
      }
    };
    socket.on('close', cleanup);
    socket.on('error', () => socket.terminate());
    const own = (who: Admission, muted = false) => {
      mine = {
        who,
        offer(target) {
          if (ended || !enabled || closing || pending || !session) throw Error('Busy');
          const item = (pending = { target, request: randomUUID(), until: performance.now() + 20000, accepted: false });
          controls({ type: 'offer', request: item.request, platform: target.platform });
          const cancel = () => {
            if (pending !== item) return;
            pending = undefined;
            clearTimeout(timeout);
            controls({ type: 'withdrawn' });
          };
          timeout = setTimeout(() => {
            cancel();
            target.cancel();
          }, 20000);
          return cancel;
        },
      };
      owners.set(who.uid, mine);
      clearTimeout(expire);
      media = bridge!.media.seat(
        who.displayName,
        (pcm) => {
          if (enabled && !closing && !ended) session?.input(pcm);
        },
        () => {
          if (!ended && !closing) session?.disconnect();
        },
      );
      media.mute(muted);
      controls({ type: 'ready', proof, muted });
    };
    const admit = async (ticket: string, platform: string) => {
      const principal = await options.redeem(ticket);
      if (ended || disposed) return;
      admittedUid = principal.uid;
      const retry = unused.get(principal.uid);
      if (retry) {
        await retry();
        if (ended || disposed) return;
      }
      const owner = owners.get(principal.uid);
      if (owner) {
        const old = owner.who;
        if (
          old.device === principal.device ||
          old.teamId !== principal.teamId ||
          old.conversationId !== principal.conversationId ||
          old.generation !== principal.generation ||
          old.channelGeneration !== principal.channelGeneration
        )
          throw Error();
        clearTimeout(expire);
        expire = setTimeout(() => socket.terminate(), 20000);
        controls({ type: 'occupied' });
        propose = () => {
          if (owners.get(principal.uid) !== owner) throw Error();
          propose = undefined;
          withdraw = owner.offer({
            next: principal,
            platform,
            listener,
            waiting: () => !ended && !disposed && socket.readyState === 1,
            cancel: () => socket.close(4004),
            ready: (current, endpoint, releaseSeat, muted) => {
              withdraw = undefined;
              bridge = current;
              session = endpoint;
              release = releaseSeat;
              own(principal, muted);
            },
          });
          clearTimeout(expire);
          controls({ type: 'waiting' });
        };
        return;
      }
      const closeSeat = await options.reserve(principal);
      if (ended || disposed) {
        await returnUnused(principal.uid, closeSeat)();
        return;
      }
      release = closeSeat;
      const current = await getRoom(principal);
      if (ended || disposed) {
        if (!current.count) current.release();
        return;
      }
      bridge = current;
      bridge.count++;
      session = bridge.room.join(principal, listener);
      if (!ended) own(principal);
    };
    const listener: Listener = {
      state: (state) => controls({ type: 'state', ...state }),
      close: () => {
        closing = true;
        if (media) track(media.close());
        controls({ type: 'stopping' });
        const deadline = setTimeout(() => socket.terminate(), 8500);
        deadline.unref();
      },
    };
    const acknowledge = async (complete: () => Promise<void>) => {
      try {
        await complete();
        controls({ type: 'ended' });
        socket.close(1000);
      } catch {
        controls({ type: 'unconfirmed' });
      }
    };
    socket.on('message', (data, binary) => {
      try {
        if (ended || (disposed && !closing)) return;
        if (binary) throw Error('Control channel accepts JSON only');
        const body = JSON.parse(data.toString());
        if (!admitting) {
          if (body.action === 'finish') {
            const complete = receipts.get(body.proof);
            if (
              !complete ||
              body.captureClosed !== true ||
              body.playbackClosed !== true ||
              Object.keys(body).length !== 4
            )
              throw Error();
            admitting = true;
            track(
              acknowledge(async () => {
                await complete();
                if (receipts.has(body.proof)) receipts.set(body.proof, async () => {});
              }),
            );
            return;
          }
          if (
            body.action !== 'join' ||
            typeof body.ticket !== 'string' ||
            Object.keys(body).some((k) => !['action', 'platform', 'ticket'].includes(k))
          )
            throw Error();
          const platform = body.platform ?? 'Web';
          if (!['Desktop', 'Web', 'Android', 'iOS'].includes(platform)) throw Error();
          admitting = true;
          track(admit(body.ticket, platform).catch(() => socket.close(4003)));
          return;
        }
        if (closing && body.action === 'released' && finishing) return;
        if (!session && body.action === 'take' && propose) {
          propose();
          return;
        }
        if (!session && body.action === 'stop') {
          withdraw?.();
          socket.close(1000);
          return;
        }
        if (!session) throw Error();
        if (!closing && (body.action === 'transfer' || body.action === 'decline')) {
          if (
            !pending ||
            body.request !== pending.request ||
            performance.now() >= pending.until ||
            !pending.target.waiting()
          ) {
            controls({ type: 'denied' });
            return;
          }
          if (body.action === 'decline') {
            pending.target.cancel();
            return;
          }
          // Stop in-flight recognition immediately. No buffered frames
          // from the previous microphone can enter the new turn.
          session.control({ action: 'interrupt' });
          pending.accepted = true;
          listener.close();
          return;
        }
        if (body.action === 'activate' && !opened && !closing) {
          opened = true;
          if (!media) throw Error();
          track(
            media
              .ticket()
              .then((livekit) => {
                if (!closing && !ended) controls({ type: 'active', livekit });
              })
              .catch(() => session?.disconnect()),
          );
          return;
        }
        if (body.action === 'joined' && opened && !closing && !enabled && !confirming && media) {
          confirming = true;
          if (typeof body.sid !== 'string' || Object.keys(body).length !== 2) throw Error();
          track(
            media
              .confirm(body.sid)
              .then(() => {
                if (!closing && !ended) {
                  enabled = true;
                  controls({ type: 'enabled' });
                }
              })
              .catch(() => session?.disconnect()),
          );
          return;
        }
        if (!opened && !closing && body.action !== 'stop') throw Error();
        if (body.action === 'released' && body.captureClosed === true && body.playbackClosed === true && closing) {
          track(acknowledge(finish));
          return;
        }
        if (closing) return;
        try {
          if (!enabled && !['stop', 'beat'].includes(body.action)) throw Error();
          session.control(body as RoomControl);
          if (body.action === 'mute') media?.mute(body.muted);
          if (body.action === 'beat') controls({ type: 'alive' });
        } catch {
          controls({ type: 'denied' });
        }
      } catch {
        socket.close(4003);
      }
    });
  });
  let draining: Promise<void> | undefined;
  return () => {
    if (draining) return draining;
    disposed = true;
    receipts.clear();
    // Stop ingress and media first. Preserve the existing channel long enough
    // for clients to acknowledge *both* devices, even when a handoff is pending.
    const empty = new Promise<void>((resolve) => wss.close(() => resolve()));
    const deadline = setTimeout(() => {
      for (const socket of sockets) socket.terminate();
    }, 8500);
    deadline.unref();
    const drains = Array.from(rooms.values(), (opening) =>
      opening.then(
        (room) => room.release(),
        () => {},
      ),
    );
    draining = (async () => {
      await empty;
      clearTimeout(deadline);
      await Promise.allSettled(drains);
      // Releasing a room can enqueue further SFU and reservation cleanup.
      while (settling.size) await Promise.allSettled([...settling]);
      await Promise.allSettled(Array.from(unused.values(), (retry) => retry()));
      if (unused.size) throw Error('Cancelled room reservation release unconfirmed');
      // Losing the control socket ends the WebSocket, not the device lease.
      if (seats.occupied) throw Error('Activated room release unconfirmed');
    })();
    return draining;
  };
}
