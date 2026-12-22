/** Shared presentation rule after verifying the final reply and its audience.
 * No service references, device settings, credentials or call grants cross this boundary. */
export type BotInputKind = 'text' | 'dictation' | 'voice_message' | 'audio_file' | 'call';
export type BotReplyPreference = 'follow' | 'text' | 'voice';
export type BotVoiceDelivery = 'none' | 'text' | 'voice' | 'live';

export function botVoiceDelivery({ version, reply, input, state, available }: {
  version: number; reply: string; input: string; state: string; available: boolean;
}): BotVoiceDelivery {
  if (state !== 'approved') return 'none';
  if (version !== 1 || available !== true || !['follow', 'text', 'voice'].includes(reply)) return 'text';
  if (input === 'call') return 'live';
  if (!['voice_message', 'text', 'dictation', 'audio_file'].includes(input)) return 'text';
  return reply === 'voice' || (reply === 'follow' && input === 'voice_message') ? 'voice' : 'text';
}
