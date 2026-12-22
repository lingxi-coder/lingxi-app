import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type { Server } from 'node:http';
import type { Member, RoomHost, TeamVoiceProvider, RemoteCandidate } from './roomContracts.js';
import { redeemHostTicket } from '../../firebase/src/voice-host.mjs';

const { WebSocketServer } = createRequire(new URL('../../../packages/bridge-client/package.json', import.meta.url))(
  'ws',
);
type Identity = {
  uid: string;
  teamId: string;
  sharedBotId: string;
  deploymentId: string;
  hostSession: string;
  hostId: string;
  accountEpoch: number;
  hostGeneration: number;
  generation: number;
  revision: number;
};
type Socket = {
  readyState: number;
  bufferedAmount: number;
  send(data: string): void;
  terminate(): void;
  ping(): void;
  on(event: 'message', cb: (bytes: Buffer, binary: boolean) => void): void;
  on(event: 'close' | 'error' | 'pong', cb: () => void): void;
};
type Pending = { finish(value?: unknown): void };
type Vote = Awaited<ReturnType<RemoteCandidate['decide']>>;
type Link = { identity: Identity; epoch: string; socket: Socket; calls: Map<string, Pending> };
const route = (team: string, bot: string) => JSON.stringify([team, bot]);
type IdentityBot = { activeDeploymentId: string; maintainer: { uid: string; generation: number }; revision: number };
export type ForwardedProvider = Pick<
  TeamVoiceProvider,
  'permit' | 'speak' | 'transcribe' | 'subscribe' | 'destination'
> & {
  remoteCandidate(id: string, member: Member): RemoteCandidate | undefined;
};

function send(link: Link, body: object) {
  if (link.socket.readyState !== 1 || link.socket.bufferedAmount > 131072) throw Error('HOST_OFFLINE');
  link.socket.send(JSON.stringify(body));
}
function cancelJob(link: Link, id: string) {
  try {
    send(link, { type: 'cancel', id });
  } catch {
    // A stalled channel cannot reliably deliver a withdrawal. Disconnect
    // so the owner cancels its pending native prompts immediately.
    link.socket.terminate();
  }
}
function ask(link: Link, id: string, body: object, signal: AbortSignal) {
  signal.throwIfAborted();
  if (link.calls.size >= 8 || link.calls.has(id)) throw Error('HOST_BUSY');
  return new Promise<unknown>((resolve, reject) => {
    const cancel = () => {
      cancelJob(link, id);
      finish();
    };
    const timer = setTimeout(cancel, 40000);
    function finish(value?: unknown) {
      if (link.calls.get(id)?.finish !== finish) return;
      link.calls.delete(id);
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      if (value === undefined) reject(Error('HOST_UNAVAILABLE'));
      else resolve(value);
    }
    link.calls.set(id, { finish });
    signal.addEventListener('abort', cancel, { once: true });
    try {
      send(link, body);
    } catch {
      // A failed speak request may still have an outstanding host bid.
      cancel();
    }
  });
}

// Dedicated host ingress. A device's connection cannot submit jobs, set
// roles, attach to another deployment, or access the command gateway.
export function installVoiceRelay(
  server: Server,
  options: { db: Parameters<typeof redeemHostTicket>[0]; path: string },
) {
  const hosts = new Map<string, Link>(),
    sockets = new Set<Socket>();
  const watchers = new Map<string, Set<() => void>>();
  const update = (team: string) => {
    for (const notify of watchers.get(team) ?? []) notify();
  };
  const wss = new WebSocketServer({
    server,
    path: options.path,
    perMessageDeflate: false,
    maxPayload: 4 * 1024 * 1024,
    verifyClient: ({ origin }: { origin: string }) => origin === 'https://desktop.lingxi.invalid',
  });
  wss.on('connection', (socket: Socket) => {
    sockets.add(socket);
    let opening = false,
      link: Link | undefined,
      alive = true;
    const deadline = setTimeout(() => socket.terminate(), 10000);
    const beat = setInterval(() => {
      if (!alive || socket.readyState !== 1) {
        socket.terminate();
        return;
      }
      alive = false;
      socket.ping();
    }, 8000);
    socket.on('pong', () => {
      alive = true;
    });
    socket.on('error', () => socket.terminate());
    socket.on('close', () => {
      clearInterval(beat);
      clearTimeout(deadline);
      sockets.delete(socket);
      if (!link) return;
      const { teamId, sharedBotId } = link.identity,
        key = route(teamId, sharedBotId);
      for (const c of link.calls.values()) c.finish();
      if (hosts.get(key) === link) {
        hosts.delete(key);
        update(teamId);
      }
    });
    socket.on('message', (bytes, binary) => {
      try {
        if (binary || (!link && bytes.length > 256)) throw Error();
        const body = JSON.parse(bytes.toString());
        if (!opening) {
          if (body.type !== 'register' || Object.keys(body).length !== 2) throw Error();
          opening = true;
          void redeemHostTicket(options.db, body.ticket)
            .then((identity: Identity) => {
              if (!sockets.has(socket) || socket.readyState !== 1) return;
              clearTimeout(deadline);
              const key = route(identity.teamId, identity.sharedBotId);
              const old = hosts.get(key);
              if (
                old &&
                (old.identity.revision > identity.revision ||
                  (old.identity.revision === identity.revision &&
                    old.identity.hostGeneration > identity.hostGeneration))
              )
                throw Error();
              link = { identity, socket, epoch: randomUUID(), calls: new Map() };
              hosts.set(key, link);
              old?.socket.terminate();
              send(link, { type: 'registered' });
              update(identity.teamId);
            })
            .catch(() => socket.terminate());
          return;
        }
        if (!link || body.type !== 'result' || typeof body.id !== 'string') throw Error();
        link.calls.get(body.id)?.finish(body.value);
      } catch {
        socket.terminate();
      }
    });
  });
  function provider(team: string, conversation: string, transcribe: RoomHost['transcribe']): ForwardedProvider {
    type Job = { link: Link; id: string; hold: boolean; ready: boolean };
    const jobs = new WeakMap<AbortSignal, Map<string, Job>>();
    const current = (bot: string) => hosts.get(route(team, bot));
    return {
      transcribe,
      subscribe(changed, lost) {
        const notify = () => {
          try {
            changed();
          } catch {
            lost();
          }
        };
        const set = watchers.get(team) ?? new Set();
        set.add(notify);
        watchers.set(team, set);
        return () => {
          set.delete(notify);
          if (!set.size) watchers.delete(team);
        };
      },
      destination(bot, identity, deployment) {
        const link = current(bot),
          record = identity as IdentityBot,
          d = deployment as Identity;
        const expected = link?.identity;
        if (
          link &&
          expected &&
          link.socket.readyState === 1 &&
          expected.uid === record.maintainer.uid &&
          expected.generation === record.maintainer.generation &&
          expected.revision === record.revision &&
          expected.deploymentId === record.activeDeploymentId &&
          expected.hostSession === d?.hostSession &&
          expected.hostGeneration === d.hostGeneration &&
          expected.hostId === d.hostId &&
          expected.accountEpoch === d.accountEpoch
        )
          return link.epoch;
      },
      remoteCandidate(bot, speaker) {
        const link = current(bot);
        if (!link) return;
        return {
          eligible: true,
          async decide(turn, signal) {
            const { uid, displayName, generation } = speaker;
            const id = turn.id;
            const vote = (await ask(
              link,
              id,
              {
                type: 'bid',
                id,
                conversation,
                kind: turn.kind,
                speaker: { uid, displayName, generation },
                text: turn.text,
                bot: turn.bot,
                addressed: turn.addressed,
                lastReplyAt: turn.lastReplyAt,
              },
              signal,
            )) as Vote;
            if (!vote?.bid || typeof vote.hold !== 'boolean' || signal.aborted || current(bot) !== link) return;
            const map = jobs.get(signal) ?? new Map();
            map.set(bot, { id, link, hold: vote.hold, ready: false });
            jobs.set(signal, map);
            const cancel = () => {
              if (map.delete(bot)) cancelJob(link, id);
            };
            signal.addEventListener('abort', cancel, { once: true });
            return vote;
          },
        };
      },
      async permit(bot, _member, id, hold, signal) {
        const job = jobs.get(signal)?.get(bot);
        if (!job || job.id !== id || job.hold !== hold || job.ready || current(bot) !== job.link || signal.aborted)
          return false;
        job.ready = true;
        return true;
      },
      async speak(bot, _text, signal) {
        const map = jobs.get(signal),
          job = map?.get(bot);
        if (!job?.ready || job.link !== current(bot)) throw Error('NO_GRANT');
        map!.delete(bot);
        const pcm = await ask(job.link, job.id, { type: 'speak', id: job.id, conversation }, signal);
        if (typeof pcm !== 'string' || !pcm || pcm.length > 3840000 || signal.aborted || current(bot) !== job.link)
          throw Error('NO_AUDIO');
        const bytes = Buffer.from(pcm, 'base64');
        if (bytes.length % 2 || bytes.toString('base64') !== pcm) throw Error('INVALID_AUDIO');
        const audio = new Int16Array(bytes.length / 2);
        for (let i = 0; i < audio.length; i++) audio[i] = bytes.readInt16LE(2 * i);
        bytes.fill(0);
        return audio;
      },
    };
  }
  return {
    provider,
    close() {
      for (const socket of sockets) socket.terminate();
      wss.close();
    },
  };
}
