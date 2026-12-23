import { useLayoutEffect, useRef, useState } from 'react';
import { audioConfigurationDefaults, resolveAudioLanguage } from '../../shared/generatedAudioConfiguration';
import { defaultNativeAudioSnapshot, type NativeAudioFlowLease } from '../../shared/nativeAudio';
import { audioFeatureGate, audioSetupGuidance } from '../audio/audioFeatureGate';
import type { UseBridge } from '../bridge/bridgeTypes';
import { useI18n } from '../i18n/useI18n';

export type QuestionAudio = Pick<UseBridge, 'audioExecute' | 'audioCancel' | 'audioFinishListen' |
  'audioRetainFlow' | 'audioSnapshot' | 'bootstrap' | 'activeSession'>;

export function useQuestionDictation(audio: QuestionAudio | undefined, requestId: number | undefined,
  index: number | null, append: (text: string) => void) {
  const { tr } = useI18n();
  const sessionId = audio?.activeSession?.sessionId;
  const current = useRef<NativeAudioFlowLease | null>(null);
  const [phase, setPhase] = useState<'idle' | 'starting' | 'listening' | 'finishing'>('idle');
  const [error, setError] = useState<string>();

  // Invalidate before cancelling so a late transcript cannot reach a different answer.
  useLayoutEffect(() => {
    setPhase('idle');
    setError(undefined);
    return () => {
      const lease = current.current;
      current.current = null;
      if (lease) void audio?.audioCancel(lease).catch(() => {});
    };
  }, [sessionId, requestId, index]);

  async function toggle() {
    if (!audio || !sessionId || index === null) return;
    const active = current.current;
    if (active) {
      if (phase !== 'listening') return;
      setPhase('finishing');
      try { await audio.audioFinishListen(active); }
      catch {
        if (current.current !== active) return;
        setError(tr('desktop_audio_gate_unavailable'));
        setPhase('listening');
      }
      return;
    }

    const voice = audio.bootstrap?.settings.voice ?? audioConfigurationDefaults();
    const gate = audioFeatureGate(voice, audio.audioSnapshot ?? defaultNativeAudioSnapshot(), 'listen');
    if (!gate.ready) {
      setError(gate.reason ?? tr('desktop_audio_gate_unavailable'));
      return;
    }
    const lease = { sessionId, leaseId: crypto.randomUUID() };
    current.current = lease;
    setError(undefined);
    setPhase('starting');
    let retained = false;
    try {
      await audio.audioRetainFlow(sessionId, lease.leaseId, true);
      retained = true;
      if (current.current !== lease) return;
      setPhase('listening');
      const { result } = await audio.audioExecute({
        type: 'listen', language: resolveAudioLanguage(voice.language, navigator.language),
      }, audio.bootstrap?.settings.voiceRevision ?? 0, undefined, lease);
      if (current.current !== lease) return;
      if (result.type === 'transcript' && result.text.trim()) append(result.text.trim());
      else if (result.type === 'failed' || result.type === 'failed_without_resource') {
        setError(audioSetupGuidance(result.error.kind, result.error.message)?.description);
      } else setError(tr('desktop_audio_guide_no_speech_detail'));
    } catch {
      if (current.current === lease) setError(tr('desktop_audio_gate_unavailable'));
    } finally {
      if (retained) {
        try { await audio.audioRetainFlow(sessionId, lease.leaseId, false); }
        catch { if (current.current === lease) setError(tr('desktop_audio_gate_unavailable')); }
      }
      if (current.current === lease) {
        current.current = null;
        setPhase('idle');
      }
    }
  }

  return { phase, error, toggle, available: Boolean(sessionId) };
}
