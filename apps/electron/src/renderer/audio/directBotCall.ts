import type { CallPlayback, CallTask, DirectVoicePort } from '../../../../../packages/teams/direct-voice';
import type { ConversationCall } from '../../../../../packages/teams/VoiceComposer';
import { browserBotPort, type RemoteVoiceTarget } from '../../../../../packages/teams/direct-bot-port';
import type { SpeechInputApi } from '../../../../../packages/teams/voice-input';
import type { NativeBotReplyLease } from '../../shared/nativeAudio';
import type { UseBridge } from '../bridge/bridgeTypes';
import { sanitizeSpeakableText } from './flow/segmenter';
import { botSpeechRequest, type BotSpeechEnvironment } from './botReplyPlayer';

export interface PersonalCall {
  bridge: Pick<UseBridge, 'sendTrackedPrompt' | 'subscribeTrackedSpeech' | 'cancelTrackedPrompt' | 'pendingPermission'
    | 'pendingAskUserQuestion' | 'audioExecute' | 'audioCancel' | 'running'>;
  environment(): BotSpeechEnvironment | undefined;
}
export type CallTarget = ConversationCall | PersonalCall;

function personalSpeech(target: PersonalCall, text: string): CallPlayback {
  const env = target.environment();
  const request = env && botSpeechRequest(env, sanitizeSpeakableText(text));
  if (!env || !request) throw new Error('VOICE_UNAVAILABLE');
  const lease: NativeBotReplyLease = { kind: 'bot-reply', ...env.owner, playbackId: crypto.randomUUID() };
  let released = false;
  const done = target.bridge.audioExecute(request, undefined, undefined, lease).then(({ result }) => {
    released = result.type === 'playback_completed' || result.type === 'owner_ended' || result.type === 'failed_without_resource';
    if (!released || result.type === 'failed_without_resource') throw new Error('PLAYBACK_FAILED');
  });
  return { done, async stop() { if (!released) await target.bridge.audioCancel(lease); } };
}

export function directBotPort(api: SpeechInputApi, target: () => CallTarget | undefined) {
  let observing: (() => void) | undefined;
  const current = () => {
    const live = target();
    return !!live && 'bridge' in live && !!live.environment();
  };
  const submit: DirectVoicePort['submit'] = async text => {
    const to = target();
    if (!to || !('bridge' in to) || !current()) throw new Error('ACCESS_LOST');
    const { bridge } = to;
    if (bridge.pendingPermission || bridge.pendingAskUserQuestion || bridge.running) throw new Error('BUSY');
    const tracked = bridge.sendTrackedPrompt(text);
    if (!tracked) throw new Error('UNAVAILABLE');
    // Register before queue completion. A fast answer can already be
    // available when the bridge returns the original send receipt.
    void tracked.queued.catch(() => {});
    return {
      id: tracked.token.clientTurnId,
      observe(stage, result) {
        let active = true;
        const off = bridge.subscribeTrackedSpeech(tracked.token, event => {
          if (!active || !current() || event.type !== 'completion' || event.token.clientTurnId !== tracked.token.clientTurnId) return;
          if (event.terminal !== 'turn_ended') { result(); return; }
          const text = event.text.trim();
          const voice = to.environment()?.preferences.reply;
          result({ text, ...(text && voice !== 'text' ? { play: () => personalSpeech(to, text) } : {}) });
        });
        observing = () => {
          const live = target();
          if (live && 'bridge' in live) stage(live.bridge.pendingPermission || live.bridge.pendingAskUserQuestion ? 'approval' : 'thinking');
        };
        observing();
        void tracked.queued.catch(() => { if (active && current()) result(); });
        return () => { active = false; observing = undefined; off(); };
      },
      cancel: () => bridge.cancelTrackedPrompt(tracked.token),
    } satisfies CallTask;
  };
  const binding = browserBotPort(api, () => {
    const to = target();
    return to && 'bridge' in to ? { current, submit, busy: to.bridge.running } satisfies RemoteVoiceTarget : to;
  });
  return { port: binding.port, refresh() { observing?.(); binding.refresh(); } };
}
