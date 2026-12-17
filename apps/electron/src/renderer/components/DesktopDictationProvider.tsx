import { teamAudioApi } from './DesktopTeamVoice';
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { TeamDictation, type DictationProps } from '../../../../../packages/teams/VoiceComposer';
import { audioConfigurationDefaults, resolveAudioLanguage } from '../../shared/generatedAudioConfiguration';
import type { NativeAudioFlowLease } from '../../shared/nativeAudio';
import { audioFeatureGate, audioSetupGuidance, canStartAudio, type AudioFeatureGate, type AudioSetupGuidance } from '../audio/audioFeatureGate';
import type { UseBridge } from '../bridge/bridgeTypes';
import { tr } from '../i18n/locale';
import { AudioSetupGuide } from './AudioSetupGuide';
import { DictationRecorderBar } from './DictationRecorderBar';
import { Icon } from './Icon';

type Host = { bridge: UseBridge; onSettings(): void };
const DictationHost = createContext<(Host & { gate: AudioFeatureGate }) | null>(null);

export function DesktopDictationProvider({ children, ...host }: Host & { children: ReactNode }) {
  if (!children) return null;
  const { audioSnapshot, bootstrap } = host.bridge;
  const prefs = bootstrap?.settings.voice ?? audioConfigurationDefaults();
  const gate = audioFeatureGate(prefs, audioSnapshot, 'listen');
  const visible = gate.visible ||
    (prefs.recognition.source === 'provider' && audioSnapshot.capabilities?.supported_operations.includes('record'));
  return <DictationHost.Provider value={{ ...host, gate }}>
    <TeamDictation.Provider value={visible ? DesktopDictation : null}>{children}</TeamDictation.Provider>
  </DictationHost.Provider>;
}

function DesktopDictation({ disabled, captureSelection, onBusy }: DictationProps) {
  const { bridge, onSettings, gate } = useContext(DictationHost)!;
  const canDictate = canStartAudio(gate);
  const [listening, setListening] = useState(false);
  const [guide, setGuide] = useState<AudioSetupGuidance | null>(null);
  const active = useRef<{ lease?: NativeAudioFlowLease; started: boolean; finishing: boolean }>();
  const { audioCancel, audioFinishListen, audioRetainFlow } = bridge;
  const revision = bridge.bootstrap?.settings.voiceRevision ?? 0;
  const prefs = bridge.bootstrap?.settings.voice ?? audioConfigurationDefaults();

  function cancel() {
    const run = active.current;
    if (!run) return;
    active.current = undefined;
    if (run.started) void audioCancel(run.lease).catch(() => {});
    setListening(false);
    onBusy(false);
  }

  useEffect(() => {
    const hide = () => { if (document.hidden) cancel(); };
    document.addEventListener('visibilitychange', hide);
    return () => { document.removeEventListener('visibilitychange', hide); cancel(); };
  }, [audioCancel, onBusy]);
  useEffect(() => setGuide(null), [revision]);
  useEffect(() => {
    if (canDictate) setGuide(current => current?.titleKey === 'audio_guide_permission_title' ? null : current);
  }, [canDictate]);

  async function start() {
    if (active.current || disabled) return;
    if (!canDictate) {
      setGuide(audioSetupGuidance('unavailable', gate.reasonCode ?? gate.reason));
      return;
    }
    const insert = captureSelection();
    // A Team chat can be open without an Agent runtime. Only lease a real session.
    const sessionId = bridge.activeSession?.sessionId;
    const lease = sessionId ? { sessionId, leaseId: crypto.randomUUID() } : undefined;
    const run = { lease, started: false, finishing: false };
    active.current = run;
    setGuide(null);
    setListening(true);
    onBusy(true);
    let retained = false;
    try {
      if (lease) {
        await audioRetainFlow(lease.sessionId, lease.leaseId, true);
        retained = true;
      }
      if (active.current !== run) return;
      run.started = true;
      const pending = bridge.audioExecute({ type: 'listen', language: resolveAudioLanguage(prefs.language, navigator.language) }, revision, undefined, lease);
      if (run.finishing) void finishListening(run);
      const { result } = await pending;
      if (active.current !== run) return;
      if (result.type === 'transcript' && result.text.trim()) insert(result.text.trim());
      if (result.type === 'failed' || result.type === 'failed_without_resource') setGuide(audioSetupGuidance(result.error.kind, result.error.message));
    } catch (error) {
      if (active.current === run) setGuide(audioSetupGuidance('unavailable', String(error)));
    } finally {
      if (retained && lease) await audioRetainFlow(lease.sessionId, lease.leaseId, false).catch(() => {});
      if (active.current === run) {
        active.current = undefined;
        setListening(false);
        onBusy(false);
      }
    }
  }

  async function finishListening(run: NonNullable<typeof active.current>) {
    try { await audioFinishListen(run.lease); }
    catch (error) {
      if (active.current === run) { cancel(); setGuide(audioSetupGuidance('unavailable', String(error))); }
    }
  }

  function finish() {
    const run = active.current;
    if (!run || run.finishing) return;
    run.finishing = true;
    if (run.started) void finishListening(run);
  }

  if (listening) return <div className="tw-dictation">
    <DictationRecorderBar audio={teamAudioApi()} onCancel={cancel} onFinish={finish} />
  </div>;
  return <>
    {guide && <div className="tw-dictation"><AudioSetupGuide guidance={guide} onOpenSettings={onSettings} onDismiss={() => setGuide(null)} /></div>}
    <button type="button" className="composer-icon-action tw-icon-btn tw-dictate" aria-label={tr('desktop_chat_start_recording')}
      title={tr('composer_record')} disabled={disabled} onMouseDown={event => event.preventDefault()} onClick={() => void start()}>
      <Icon name="mic" size={18} color="currentColor" stroke={1.8} />
    </button>
  </>;
}
