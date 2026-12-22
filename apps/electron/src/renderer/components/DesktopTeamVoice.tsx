import type { ReactNode } from 'react';
import { BotSpeechTools } from './BotSpeechTools';
import { TeamBotSpeech, TeamVoiceCapture, type BotSpeechSlotProps } from '../../../../../packages/teams/VoiceComposer';
import { limitTeamVoiceWav, type StartTeamVoice } from '../../../../../packages/teams/voice-capture';

export function teamAudioApi() {
  return typeof window === 'undefined' ? undefined : window.lingxi?.audio;
}

export const startDesktopTeamVoice: StartTeamVoice = async signal => {
  const audio = teamAudioApi();
  if (!audio) throw new Error('Desktop audio unavailable');
  signal.throwIfAborted();
  const started = await audio.execute({ type: 'start_recording', sample_rate_hz: 16_000, format: 'wav' });
  if (started.result.type !== 'recording_started') {
    if (started.result.type === 'failed' || started.result.type === 'failed_without_resource') throw new Error(started.result.error.kind);
    throw new Error('recording unavailable');
  }
  const handle = started.result.handle;
  let stopping: Promise<Blob> | undefined;
  const stop = () => stopping ??= audio.execute({ type: 'stop_recording', handle }).then(({ result }) => {
    if (result.type !== 'recording') throw new Error('recording unavailable');
    return limitTeamVoiceWav(Uint8Array.from(atob(result.audio_base64), character => character.charCodeAt(0)));
  }).finally(() => signal.removeEventListener('abort', cancel));
  const cancel = () => { void stop().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) { cancel(); signal.throwIfAborted(); }
  return { stop, cancel };
};

function DesktopSpeechTools(props: BotSpeechSlotProps) {
  const api = teamAudioApi()?.botVoice?.speech;
  return api ? <BotSpeechTools {...props} api={api} record={startDesktopTeamVoice} /> : null;
}

export function DesktopTeamVoice({ children }: { children: ReactNode }) {
  return <TeamVoiceCapture.Provider value={startDesktopTeamVoice}>
    <TeamBotSpeech.Provider value={DesktopSpeechTools}>{children}</TeamBotSpeech.Provider>
  </TeamVoiceCapture.Provider>;
}
