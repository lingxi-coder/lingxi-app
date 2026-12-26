import { teamAudioApi } from './DesktopTeamVoice';
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { TeamDictation, type DictationProps } from '../../../../../packages/teams/VoiceComposer';
import { audioConfigurationDefaults, resolveAudioLanguage } from '../../shared/generatedAudioConfiguration';
import { DictationRun } from '../audio/dictationRun';
import { blockedAudioGuidance, dictationGate, audioSetupGuidance, canStartAudio, type AudioSetupGuidance } from '../audio/audioFeatureGate';
import type { UseBridge } from '../bridge/bridgeTypes';
import { tr } from '../i18n/locale';
import { AudioSetupGuide } from './AudioSetupGuide';
import { DictationRecorderBar } from './DictationRecorderBar';
import { Icon } from './Icon';

type Host = { bridge: UseBridge; onSettings(): void };
const DictationHost = createContext<(Host & ReturnType<typeof dictationGate>) | null>(null);

export function DesktopDictationProvider({ children, ...host }: Host & { children: ReactNode }) {
  if (!children) return null;
  const { audioSnapshot, bootstrap } = host.bridge;
  const prefs = bootstrap?.settings.voice ?? audioConfigurationDefaults();
  const input = dictationGate(prefs, audioSnapshot, bootstrap?.providerAccountSnapshot);
  const visible = input.gate.visible;
  return <DictationHost.Provider value={{ ...host, ...input }}>
    <TeamDictation.Provider value={visible ? DesktopDictation : null}>{children}</TeamDictation.Provider>
  </DictationHost.Provider>;
}

function DesktopDictation({ disabled, captureSelection, onBusy }: DictationProps) {
  const { bridge, onSettings, gate, selectionKey, accountName, issue } = useContext(DictationHost)!;
  const canDictate = canStartAudio(gate);
  const [listening, setListening] = useState(false);
  const [guide, setGuide] = useState<AudioSetupGuidance | null>(null);
  const active = useRef<{ operation: DictationRun; started: boolean; finishing: boolean }>();
  const { audioCancel, audioFinishListen } = bridge;
  const revision = bridge.bootstrap?.settings.voiceRevision ?? 0;
  const prefs = bridge.bootstrap?.settings.voice ?? audioConfigurationDefaults();

  function cancel() {
    const run = active.current;
    if (!run) return;
    active.current = undefined;
    run.operation.cancel();
    setListening(false);
    onBusy(false);
  }

  useEffect(() => {
    const hide = () => { if (document.hidden) cancel(); };
    document.addEventListener('visibilitychange', hide);
    return () => { document.removeEventListener('visibilitychange', hide); cancel(); };
  }, [audioCancel, onBusy]);
  // Invalidate the insertion callback synchronously on selection changes,
  // even when the session follows a new account without a settings change.
  useLayoutEffect(() => {
    cancel();
    setGuide(issue ? audioSetupGuidance('unavailable', issue, 'recognition') : null);
    return cancel;
  }, [revision, bridge.activeSession?.sessionId, selectionKey, issue]);
  useEffect(() => {
    if (canDictate) setGuide(current => current?.titleKey === 'audio_guide_permission_title' ? null : current);
  }, [canDictate]);

  async function start() {
    if (active.current || disabled) return;
    if (!canDictate) {
      setGuide(blockedAudioGuidance(gate, () => bridge.audioRequest({ type: 'get_snapshot' })));
      return;
    }
    const insert = captureSelection();
    const operation = new DictationRun(bridge, bridge.activeSession?.sessionId);
    const run = { operation, started: false, finishing: false };
    active.current = run;
    setGuide(null);
    setListening(true);
    onBusy(true);
    try {
      if (operation.lease) await operation.retain();
      if (active.current !== run) return;
      run.started = true;
      const pending = bridge.audioExecute({ type: 'listen', language: resolveAudioLanguage(prefs.language, navigator.language) }, revision, undefined, operation.lease);
      if (run.finishing) void finishListening(run);
      const { result } = await pending;
      if (active.current !== run) return;
      if (result.type === 'transcript' && result.text.trim()) insert(result.text.trim());
      if (result.type === 'failed' || result.type === 'failed_without_resource') setGuide(audioSetupGuidance(result.error.kind, result.error.message, 'recognition'));
    } catch (error) {
      if (active.current === run) setGuide(audioSetupGuidance('unavailable', error instanceof Error ? error.message : String(error), 'recognition'));
    } finally {
      if (active.current === run) {
        active.current = undefined;
        setListening(false);
        onBusy(false);
      }
      operation.release();
    }
  }

  async function finishListening(run: NonNullable<typeof active.current>) {
    try { await audioFinishListen(run.operation.lease); }
    catch (error) {
      if (active.current === run) { cancel(); setGuide(audioSetupGuidance('unavailable', error instanceof Error ? error.message : String(error), 'recognition')); }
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
    {guide && <div className="tw-dictation"><AudioSetupGuide guidance={guide}
      accountName={guide.titleKey.startsWith('desktop_flow_cloud_') ? accountName() : undefined} onOpenSettings={onSettings} onDismiss={() => setGuide(null)} /></div>}
    <button type="button" className="composer-icon-action tw-icon-btn tw-dictate" aria-label={tr('desktop_chat_start_recording')}
      title={tr('composer_record')} disabled={disabled} onMouseDown={event => event.preventDefault()} onClick={() => void start()}>
      <Icon name="mic" size={18} color="currentColor" stroke={1.8} />
    </button>
  </>;
}
