import { useLayoutEffect, useRef, useState } from 'react';
import type { CallPlayback } from '../../../../../packages/teams/direct-voice';
import type { BotUi } from '../../shared/bots';
import { defaultBotVoice, resolveBotVoice } from '../../shared/botVoice';
import { audioConfigurationDefaults, resolveAudioLanguage } from '../../shared/generatedAudioConfiguration';
import type { UseBridge } from '../bridge/bridgeTypes';
import { tr } from '../i18n/locale';
import { audioFeatureGate } from './audioFeatureGate';
import { DictationRun } from './dictationRun';
import { personalSpeech } from './directBotCall';
import { sanitizeSpeakableText } from './flow/segmenter';
import { voiceSelection, withKnownVoiceQuota } from './voiceAccounts';

export interface TranscriptAudio {
  bridge: UseBridge;
  bot?: Pick<BotUi, 'botId' | 'voice' | 'revision'>;
}

/** A retained lease makes stopping this reply independent of dictation and other speakers. */
export function speakTranscriptText(bridge: Pick<UseBridge, 'audioRetainFlow' | 'audioExecute' | 'audioCancel' | 'bootstrap'>,
  sessionId: string, markdown: string): CallPlayback {
  const run = new DictationRun(bridge, sessionId);
  let stopped = false;
  const done = (async () => {
    const text = sanitizeSpeakableText(markdown);
    if (!text) throw new Error('No speakable text');
    const settings = bridge.bootstrap?.settings;
    const voice = settings?.voice ?? audioConfigurationDefaults();
    try {
      await run.retain();
      if (stopped) return;
      const { result } = await bridge.audioExecute({
        type: 'speak', text, rate: voice.rate,
        language: resolveAudioLanguage(voice.language, navigator.language),
      }, settings?.voiceRevision ?? 0, undefined, run.lease);
      if (result.type !== 'playback_completed' && result.type !== 'owner_ended') throw new Error('Playback failed');
    } finally {
      run.release();
    }
  })();
  return { done, async stop() { stopped = true; run.cancel(); } };
}

/** One player per transcript, independent of mounted/virtualized message rows. */
export function useTranscriptSpeech(host: TranscriptAudio | undefined, sessionKey: string) {
  const bridge = host?.bridge;
  const bot = host?.bot;
  const snapshot = bridge?.audioSnapshot;
  const context = snapshot?.sessionContext;
  const sessionId = bridge?.activeSession?.sessionId;
  const settings = bridge?.bootstrap?.settings;
  const revision = settings?.voiceRevision ?? 0;
  const directory = bridge?.bootstrap?.providerAccountSnapshot;
  const voice = settings?.voice ?? audioConfigurationDefaults();
  const prefs = bot?.voice ?? defaultBotVoice;
  const speech = bot ? resolveBotVoice(voice, prefs, context?.accountScope).configuration.speech : voice.speech;
  const owner = voiceSelection(speech, snapshot, directory).key;
  const player = useRef<CallPlayback>();
  const [playing, setPlaying] = useState<string>();
  const [failed, setFailed] = useState<string>();
  const stop = () => {
    const current = player.current;
    player.current = undefined;
    setPlaying(undefined);
    void current?.stop().catch(() => {});
  };
  useLayoutEffect(() => {
    setFailed(undefined);
    if (!sessionId) return;
    const hide = () => { if (document.hidden) stop(); };
    document.addEventListener('visibilitychange', hide);
    return () => { document.removeEventListener('visibilitychange', hide); stop(); };
  }, [sessionKey, sessionId, bot?.botId, bot?.revision, revision, owner, context?.sessionId]);

  if (!bridge || !snapshot || !sessionId || sessionId !== sessionKey || bridge.sessionLoading || settings?.audioConfigurationError
    || bridge.activeBotId !== bot?.botId || context && context.sessionId !== sessionId) return;
  const gate = bot ? undefined : audioFeatureGate(voice, withKnownVoiceQuota(voice, snapshot, directory), 'speak');
  const busy = !!playing || snapshot.activePlaybackCount > 0 || snapshot.activeRecordingCount > 0 || snapshot.activity !== 'idle';
  return (id: string, text: string) => ({
    playing: playing === id,
    disabled: playing !== id && (busy || gate?.ready === false),
    title: playing === id ? undefined : busy ? tr('desktop_audio_gate_busy')
      : gate?.reason ?? (failed === id ? tr('chat_response_read_failed') : undefined),
    toggle() {
      if (playing === id) { stop(); return; }
      if (busy || gate?.ready === false || player.current || document.hidden) return;
      const current = bot ? personalSpeech({ bridge, environment: () => ({
        global: voice, preferences: prefs, snapshot, directory,
        owner: { sessionId, botId: bot.botId, botRevision: bot.revision, voiceRevision: revision,
          accountScope: context?.accountScope, profileId: context?.profileId },
      }) }, text) : speakTranscriptText(bridge, sessionId, text);
      player.current = current;
      setPlaying(id);
      setFailed(undefined);
      void current.done.catch(() => {
        if (player.current === current) setFailed(id);
      }).finally(() => {
        if (player.current === current) { player.current = undefined; setPlaying(undefined); }
      });
    },
  });
}
