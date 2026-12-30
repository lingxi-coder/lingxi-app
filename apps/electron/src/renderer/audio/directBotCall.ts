import { CallPlaybackFailure, type CallPlayback, type CallTask, type DirectVoicePort } from '../../../../../packages/teams/direct-voice';
import type { ConversationCall } from '../../../../../packages/teams/VoiceComposer';
import { browserBotPort, type RemoteVoiceTarget } from '../../../../../packages/teams/direct-bot-port';
import type { SpeechInputApi } from '../../../../../packages/teams/voice-input';
import type { NativeBotReplyLease } from '../../shared/nativeAudio';
import type { UseBridge } from '../bridge/bridgeTypes';
import { sanitizeSpeakableText } from './flow/segmenter';
import { resolveBotVoice } from '../../shared/botVoice';
import { botVoiceProblem, botVoiceProblemLabel, type BotVoiceProblem } from './botVoiceStatus';
import { botSpeechRequest, prepareBotSpeech, type BotSpeechEnvironment } from './botReplyPlayer';

export interface PersonalCall {
  bridge: Pick<UseBridge, 'sendTrackedPrompt' | 'subscribeTrackedSpeech' | 'cancelTrackedPrompt' | 'pendingPermission'
    | 'pendingAskUserQuestion' | 'audioExecute' | 'audioCancel' | 'audioRequest' | 'running'>;
  environment(): BotSpeechEnvironment | undefined;
}
export type CallTarget = ConversationCall | PersonalCall;

/** The call dialog can show a known block before the first spoken reply. */
export function knownPlaybackWarning(target?: CallTarget) {
  if (!target || !('bridge' in target)) return;
  const env = target.environment();
  if (!env || env.preferences.reply === 'text') return;
  const { configuration, issue } = resolveBotVoice(env.global, env.preferences, env.snapshot.sessionContext?.accountScope);
  if (issue === 'account') return botVoiceProblemLabel({ code: issue });
  const problem = botVoiceProblem(configuration, env.snapshot, env.directory);
  return problem && botVoiceProblemLabel(problem);
}

export function personalSpeech(target: PersonalCall, text: string): CallPlayback {
  const body = sanitizeSpeakableText(text);
  let lease: NativeBotReplyLease | undefined;
  let preparing = true;
  let stopPreview: () => void;
  const done = new Promise<void>((resolve, reject) => {
    stopPreview = () => { preparing = false; resolve(); };
    const fail = (problem?: BotVoiceProblem) => {
      preparing = false;
      reject(problem ? new CallPlaybackFailure(botVoiceProblemLabel(problem)) : new Error('PLAYBACK_FAILED'));
    };
    const pending = prepareBotSpeech(target.bridge, () => target.environment(), () => preparing, env => {
      preparing = false;
      const request = body && botSpeechRequest(env, body);
      const { configuration } = resolveBotVoice(env.global, env.preferences, env.snapshot.sessionContext?.accountScope);
      const problem = (error?: unknown) => botVoiceProblem(configuration, env.snapshot, env.directory, true, error);
      if (!request) { fail(problem()); return; }
      lease = { kind: 'bot-reply', ...env.owner, playbackId: crypto.randomUUID() };
      return target.bridge.audioExecute(request, undefined, undefined, lease).then(({ result }) => {
        if (result.type === 'playback_completed' || result.type === 'owner_ended' || result.type === 'failed_without_resource') {
          lease = undefined;
        }
        if (result.type === 'failed' || result.type === 'failed_without_resource') {
          fail(problem(result.error.message));
        } else if (lease) fail();
        else resolve();
      }).catch(error => fail(problem(error)));
    }, fail);
    void pending?.catch(() => fail());
  });
  return { done, async stop() {
    if (preparing) stopPreview();
    if (lease) await target.bridge.audioCancel(lease);
  } };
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
