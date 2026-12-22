import type { TeamVoiceProvider } from '../../../../audio-bridge/src/roomContracts.js';
import type { TeamVoiceHost } from './replyVoice.js';
import type { CallCandidate } from './callReply.js';
import type { Member } from '../../../../audio-bridge/src/roomContracts.js';
import { isTeamVoiceWav } from '../../../../../packages/teams/attachments.js';
import type { NativeAudioManager } from '../audio/nativeAudioManager.js';

export type PublishedVoice = {
  instanceId: string;
  owner: string;
  generation: number;
  revision: number;
  deployment: string;
  decision?: CallCandidate['decision'];
};
export interface RoomOwner {
  store: TeamVoiceProvider['store'];
  voice: TeamVoiceHost;
  resolve(id: string): PublishedVoice | undefined;
  subscribe: TeamVoiceProvider['subscribe'];
  draft(bot: string, member: Member, text: string, signal: AbortSignal): Promise<string>;
  review(bot: string, reply: string, signal: AbortSignal): Promise<boolean>;
}

// The room operator owns shared recognition. Never route PCM to a Bot
// maintainer as a side effect of enabling temporary text.
export function roomRecognizer(
  audio: Pick<NativeAudioManager, 'recognizeBotSegment'>,
): TeamVoiceProvider['transcribe'] {
  return async (pcm, signal) => {
    signal.throwIfAborted();
    if (!pcm.length || pcm.length % 3 || pcm.length > 48000 * 15) throw Error('INVALID_AUDIO');
    const mono = new Int16Array(pcm.length / 3);
    for (let i = 0; i < mono.length; i++) mono[i] = Math.round((pcm[3 * i]! + pcm[3 * i + 1]! + pcm[3 * i + 2]!) / 3);
    try {
      return await audio.recognizeBotSegment(mono, signal);
    } finally {
      mono.fill(0);
    }
  };
}

function playback(wave: string) {
  const bytes = Buffer.from(wave, 'base64');
  try {
    if (!isTeamVoiceWav(bytes) || bytes.readUInt32LE(24) !== 16000 || bytes.length > 44 + 30 * 32000)
      throw Error('INVALID_AUDIO');
    const pcm = new Int16Array(((bytes.length - 44) * 3) / 2);
    for (let i = 44, j = 0; i < bytes.length; i += 2, j += 3) pcm.fill(bytes.readInt16LE(i), j, j + 3);
    return pcm;
  } finally {
    bytes.fill(0);
  }
}

export function publishedRoomVoice(owner: RoomOwner, transcribe: TeamVoiceProvider['transcribe']): TeamVoiceProvider {
  const authorized = new WeakMap<AbortSignal, Map<string, { stamp: string; member: Member; hold: boolean }>>();
  const resolve = (bot: string) => {
    const b = owner.resolve(bot);
    if (!b) return;
    const preference = owner.voice.preference(b.instanceId, 'voice_message');
    if (!preference) return;
    const settings = owner.store.get(b.instanceId).autoReply;
    const stamp = JSON.stringify([
      b.instanceId,
      b.owner,
      b.generation,
      b.revision,
      b.deployment,
      preference.preset,
      settings,
    ]);
    return { b, stamp, settings, preset: preference.preset };
  };
  return {
    transcribe,
    store: owner.store,
    subscribe: owner.subscribe,
    destination(bot, value) {
      const identity = value as {
        maintainer?: { uid: string; generation: number };
        revision: number;
        activeDeploymentId: string;
      };
      const current = resolve(bot),
        b = current?.b;
      if (
        b &&
        b.owner === identity.maintainer?.uid &&
        b.generation === identity.maintainer.generation &&
        b.deployment === identity.activeDeploymentId &&
        b.revision === identity.revision
      )
        return current.stamp;
    },
    binding(bot) {
      const current = resolve(bot);
      if (current) return { instanceId: current.b.instanceId, eligible: true, decision: current.b.decision };
    },
    async permit(bot, member, _id, hold, signal) {
      const current = resolve(bot);
      if (!current || signal.aborted) return false;
      const grants = authorized.get(signal) ?? new Map();
      if (grants.has(bot)) return false;
      grants.set(bot, { stamp: current.stamp, member, hold: hold || current.settings.approval === 'always' });
      authorized.set(signal, grants);
      return true;
    },
    async speak(bot, text, signal) {
      const grants = authorized.get(signal),
        grant = grants?.get(bot);
      if (!grant) throw Error('ROOM_NOT_AUTHORIZED');
      grants!.delete(bot);
      const check = () => {
        signal.throwIfAborted();
        const current = resolve(bot);
        if (!current || grant.stamp !== current.stamp) throw Error('ROOM_HOST_CHANGED');
        return current;
      };
      check();
      const answer = (await owner.draft(bot, grant.member, text, signal)).trim();
      if (!answer || answer.length > 2048) throw Error('ROOM_REPLY_INVALID');
      check();
      if (grant.hold && !(await owner.review(bot, answer, signal))) throw Error('ROOM_REPLY_DECLINED');
      const { b, preset } = check();
      const wave = await owner.voice.synthesize(b.instanceId, preset, answer, signal);
      check();
      return playback(wave);
    },
  };
}
