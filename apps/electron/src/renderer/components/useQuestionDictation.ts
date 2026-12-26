import { useLayoutEffect, useRef, useState } from 'react';
import { audioConfigurationDefaults, resolveAudioLanguage } from '../../shared/generatedAudioConfiguration';
import { DictationRun } from '../audio/dictationRun';
import { dictationGate, audioSetupGuidance, type AudioSetupGuidance } from '../audio/audioFeatureGate';
import type { UseBridge } from '../bridge/bridgeTypes';
import { useI18n } from '../i18n/useI18n';

export type QuestionAudio = Pick<UseBridge, 'audioExecute' | 'audioCancel' | 'audioFinishListen' |
  'audioRetainFlow' | 'audioRequest' | 'audioSnapshot' | 'bootstrap' | 'activeSession'>;

export function useQuestionDictation(audio: QuestionAudio | undefined, requestId: number | undefined,
  index: number | null, append: (text: string) => void) {
  const { tr } = useI18n();
  const sessionId = audio?.activeSession?.sessionId;
  const voice = audio?.bootstrap?.settings.voice ?? audioConfigurationDefaults();
  const input = audio?.audioSnapshot && dictationGate(voice, audio.audioSnapshot, audio.bootstrap?.providerAccountSnapshot);
  const revision = audio?.bootstrap?.settings.voiceRevision ?? 0;
  const ready = Boolean(sessionId && !audio?.bootstrap?.settings.audioConfigurationError && input?.gate.ready);
  const describe = (guide: AudioSetupGuidance | null) => {
    if (!guide) return;
    const name = guide.titleKey.startsWith('desktop_flow_cloud_') && input?.accountName();
    return [tr(guide.titleKey), name, tr(guide.descriptionKey)].filter(Boolean).join(' · ');
  };
  const current = useRef<DictationRun | null>(null);
  const [phase, setPhase] = useState<'idle' | 'starting' | 'listening' | 'finishing'>('idle');
  const [error, setError] = useState<string>();

  // Invalidate before cancelling so a late transcript cannot reach a different answer.
  useLayoutEffect(() => {
    setPhase('idle');
    setError(undefined);
    return () => {
      const run = current.current;
      current.current = null;
      run?.cancel();
    };
  }, [sessionId, requestId, index, revision, input?.selectionKey, input?.issue]);

  async function toggle() {
    if (!audio || !sessionId || index === null) return;
    const active = current.current;
    if (active) {
      if (phase !== 'listening') return;
      setPhase('finishing');
      try { await audio.audioFinishListen(active.lease); }
      catch {
        if (current.current !== active) return;
        setError(tr('desktop_audio_gate_unavailable'));
        setPhase('listening');
      }
      return;
    }

    if (!ready) return;
    const run = new DictationRun(audio, sessionId);
    current.current = run;
    setError(undefined);
    setPhase('starting');
    try {
      await run.retain();
      if (current.current !== run) return;
      setPhase('listening');
      const { result } = await audio.audioExecute({
        type: 'listen', language: resolveAudioLanguage(voice.language, navigator.language),
      }, revision, undefined, run.lease);
      if (current.current !== run) return;
      if (result.type === 'transcript' && result.text.trim()) append(result.text.trim());
      else if (result.type === 'failed' || result.type === 'failed_without_resource') {
        setError(describe(audioSetupGuidance(result.error.kind, result.error.message, 'recognition')));
      } else setError(tr('desktop_audio_guide_no_speech_detail'));
    } catch (cause) {
      if (current.current === run) setError(describe(audioSetupGuidance('unavailable',
        cause instanceof Error ? cause.message : String(cause), 'recognition')));
    } finally {
      if (current.current === run) {
        current.current = null;
        setPhase('idle');
      }
      run.release();
    }
  }

  const blocked = sessionId && input?.issue
    ? describe(audioSetupGuidance('unavailable', input.issue, 'recognition')) : undefined;
  // A manual recheck only refreshes readiness. A separate gesture starts recording.
  const retry = blocked && audio ? () => {
    void audio.audioRequest({ type: 'get_snapshot' }).catch(() => {});
  } : undefined;
  return { phase, error: blocked ?? error, retry, toggle, available: ready || phase !== 'idle' };
}
