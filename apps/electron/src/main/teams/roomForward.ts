import { openTeamMedia } from '@lingxi/bridge-client';
import { callBid, readReplySettings } from './callReply.js';
import type { RoomBid, TeamVoiceProvider } from '../../../../audio-bridge/src/roomContracts.js';

type Registration = { url: string; ticket: string } | { disabled: true };
interface Job {
  stop: AbortController;
  expiry: ReturnType<typeof setTimeout>;
  conversation: string;
  grant?: () => Promise<Int16Array>;
}
export interface PublishedRoute {
  teamId: string;
  sharedBotId: string;
  deploymentId: string;
  generation: number;
  revision: number;
  ownerUid: string;
  hostId: string;
  hostSession: string;
  accountEpoch: number;
}

/** An outbound connection for one current publication. No caller-supplied
 * URL, tools, audio input, arbitrary model route, or approval override. */
export function maintainVoiceHost(
  route: PublishedRoute,
  options: {
    register: () => Promise<Registration>;
    current: () => boolean;
    provider: (conversation: string) => TeamVoiceProvider;
    connect?: typeof openTeamMedia;
    disabled?(): void;
  },
) {
  let disposed = false,
    delay = 500,
    connection: ReturnType<typeof openTeamMedia> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const jobs = new Map<string, Job>();
  const cancel = (id: string) => {
    const job = jobs.get(id);
    jobs.delete(id);
    if (!job) return;
    clearTimeout(job.expiry);
    job.stop.abort();
  };
  const live = () => {
    try {
      return !disposed && options.current();
    } catch {
      return false;
    }
  };
  function schedule() {
    if (!live() || retry) return;
    retry = setTimeout(() => {
      retry = undefined;
      void start();
    }, delay);
    retry.unref();
    delay = Math.min(30000, delay * 2);
  }
  async function start() {
    if (!live()) return;
    try {
      const registration = await options.register();
      if (!live()) return;
      if ('disabled' in registration) {
        options.disabled?.();
        return;
      }
      const socket = (connection = (options.connect ?? openTeamMedia)(registration.url));
      let ready = false;
      const watchdog = setTimeout(() => socket.terminate(), 12000);
      watchdog.unref();
      const requireCurrent = () => {
        if (!live() || connection !== socket || socket.readyState !== 1) throw Error('HOST_NOT_CURRENT');
      };
      const send = (value: object) => {
        requireCurrent();
        if (socket.bufferedAmount > 4194304) throw Error('HOST_BACKPRESSURE');
        socket.send(JSON.stringify(value));
      };
      socket.on('ping', () => {
        if (!live()) socket.terminate();
        else watchdog.refresh();
      });
      socket.on('open', () => {
        try {
          send({ type: 'register', ticket: registration.ticket });
        } catch {
          socket.terminate();
        }
      });
      socket.on('close', () => {
        clearTimeout(watchdog);
        if (connection !== socket) return;
        connection = undefined;
        for (const id of jobs.keys()) cancel(id);
        schedule();
      });
      socket.on('error', () => socket.terminate());
      socket.on('message', (data, binary) => {
        let id = '';
        void (async () => {
          requireCurrent();
          if (binary || !Buffer.isBuffer(data) || data.length > 65536) throw Error();
          const msg = JSON.parse(data.toString());
          if (!ready) {
            if (msg.type !== 'registered') throw Error();
            ready = true;
            delay = 500;
            watchdog.refresh();
            return;
          }
          if (typeof msg.id !== 'string' || !/^[0-9a-f-]{36}$/.test(msg.id)) throw Error();
          id = msg.id;
          if (msg.type === 'cancel') {
            cancel(id);
            return;
          }
          if (typeof msg.conversation !== 'string' || !/^[a-zA-Z0-9_-]{8,128}$/.test(msg.conversation)) throw Error();
          if (msg.type === 'speak') {
            const job = jobs.get(id);
            if (!job?.grant || job.conversation !== msg.conversation) throw Error();
            const grant = job.grant;
            job.grant = undefined;
            const audio = await grant();
            try {
              job.stop.signal.throwIfAborted();
              if (audio.length < 1 || audio.length > 1440000) throw Error();
              send({
                type: 'result',
                id,
                value: Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength).toString('base64'),
              });
            } finally {
              audio.fill(0);
              cancel(id);
            }
            return;
          }
          if (
            msg.type !== 'bid' ||
            jobs.has(id) ||
            jobs.size >= 8 ||
            !['group', 'channel'].includes(msg.kind) ||
            msg.bot?.sharedBotId !== route.sharedBotId ||
            typeof msg.bot.name !== 'string' ||
            typeof msg.bot.description !== 'string' ||
            typeof msg.speaker?.uid !== 'string' ||
            !Number.isSafeInteger(msg.speaker.generation) ||
            typeof msg.speaker.displayName !== 'string' ||
            typeof msg.text !== 'string' ||
            !msg.text.trim() ||
            msg.text.length > 8192 ||
            typeof msg.addressed !== 'boolean'
          )
            throw Error();
          const bot = route.sharedBotId,
            source = options.provider(msg.conversation);
          const member: RoomBid['member'] = {
            uid: msg.speaker.uid,
            displayName: msg.speaker.displayName,
            generation: msg.speaker.generation,
            device: 'room',
          };
          const identity = {
            maintainer: { uid: route.ownerUid, generation: route.generation },
            revision: route.revision,
            activeDeploymentId: route.deploymentId,
          };
          const stamp = source.destination(bot, identity);
          const binding = source.binding(bot, member);
          if (!stamp || !binding?.eligible) throw Error();
          const stop = new AbortController();
          const job: Job = { stop, conversation: msg.conversation, expiry: setTimeout(() => cancel(id), 45000) };
          job.expiry.unref();
          jobs.set(id, job);
          const signal = stop.signal;
          const check = () => {
            signal.throwIfAborted();
            requireCurrent();
            if (source.destination(bot, identity) !== stamp) throw Error();
          };
          const vote = await callBid(
            {
              eligible: true,
              bot: msg.bot,
              conversation: { kind: msg.kind },
              addressed: msg.addressed,
              lastReplyAt: msg.lastReplyAt,
              settings: readReplySettings(source.store, binding.instanceId),
              decision: binding.decision,
            },
            member,
            msg.text,
            Date.now(),
            signal,
          );
          check();
          if (!vote || vote.bid.tier === 'decline') {
            cancel(id);
            send({ type: 'result', id, value: null });
            return;
          }
          job.grant = async () => {
            check();
            if (!(await source.permit(bot, member, id, vote.hold, signal))) throw Error();
            check();
            return source.speak(bot, msg.text, signal);
          };
          send({ type: 'result', id, value: vote });
        })().catch(() => {
          if (!id) {
            socket.terminate();
            return;
          }
          cancel(id);
          try {
            send({ type: 'result', id });
          } catch {
            socket.terminate();
          }
        });
      });
    } catch {
      schedule();
    }
  }
  void start();
  return () => {
    disposed = true;
    clearTimeout(retry);
    for (const id of jobs.keys()) cancel(id);
    connection?.terminate();
  };
}
