import type { Authority } from './consent.js';
import type { CallCandidate, readReplySettings } from '../../electron/src/main/teams/callReply.js';

export interface Member {
  uid: string;
  generation: number;
  device: string;
  displayName: string;
}
export interface RoomConversation {
  kind: 'group' | 'channel';
  title?: string;
  participants: string[];
  autoReply?: { targets: string[]; maxReplies?: number; humanMentions?: string };
  executionPolicy?: { targets: string[] };
}
export interface RoomBid {
  id: string;
  member: Member;
  bot: CallCandidate['bot'];
  text: string;
  addressed: boolean;
  at: number;
  lastReplyAt?: number;
  kind: RoomConversation['kind'];
}
export type RemoteCandidate = {
  eligible: true;
  decide: (
    turn: RoomBid,
    signal: AbortSignal,
  ) => ReturnType<typeof import('../../electron/src/main/teams/callReply.js').callBid>;
};
export interface RoomHost extends Authority {
  // All of these are resolved by the authenticated team service, never from a client packet.
  current(member: Member): boolean;
  conversation(): RoomConversation;
  bots(): CallCandidate['bot'][];
  addressees(): Array<{ sharedBotId: string; name: string }>;
  mayBid(bot: string, speaker: Member, signal: AbortSignal, audience: readonly Member[]): Promise<boolean>;
  /** One committed read per utterance. Each winner still needs an independent permit. */
  mayBidMany?(
    bots: readonly string[],
    speaker: Member,
    signal: AbortSignal,
    audience: readonly Member[],
  ): Promise<ReadonlySet<string>>;
  candidate(
    id: string,
    speaker: Member,
  ): Pick<CallCandidate, 'settings' | 'decision' | 'eligible'> | RemoteCandidate | undefined;
  transcribe(pcm: Int16Array, signal: AbortSignal): Promise<string>;
  original?(id: string, pcm: Int16Array, signal: AbortSignal): void;
  // Redeem quota and, where required, complete the maintainer's approval before speech.
  permit(
    id: string,
    speaker: Member,
    utterance: string,
    hold: boolean,
    signal: AbortSignal,
    audience: readonly Member[],
  ): Promise<boolean>;
  speak(id: string, text: string, signal: AbortSignal): Promise<Int16Array>;
  mentionsPerson(text: string): boolean;
}
export type TeamVoiceProvider = Pick<RoomHost, 'transcribe' | 'speak' | 'original'> & {
  // The participant list stays on the room server.
  permit(id: string, speaker: Member, utterance: string, hold: boolean, signal: AbortSignal): Promise<boolean>;
  store: Parameters<typeof readReplySettings>[0];
  binding(
    bot: string,
    member: Member,
  ): { instanceId: string; eligible: boolean; decision?: CallCandidate['decision'] } | undefined;
  destination(bot: string, identity: unknown, deployment?: unknown): string | undefined;
  subscribe(changed: () => void, lost: () => void): () => void;
};
