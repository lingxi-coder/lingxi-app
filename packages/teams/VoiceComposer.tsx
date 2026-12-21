import { type ComponentType, createContext, useContext, useEffect, useRef, useState } from 'react';
import { useTeamsText } from './i18n.js';
import { Icon } from './ui';
import { startBrowserTeamVoice, VOICE_SECONDS, type StartTeamVoice, type TeamVoiceSession } from './voice-capture.js';

export interface DictationProps {
  disabled: boolean;
  onBusy(busy: boolean): void;
  captureSelection(): (text: string) => void;
}
export interface ConversationCall {
  workspace: import('./workspace.js').TeamsWorkspace;
  conversationId: string;
  botId: string;
  generation: number;
  teamId: string;
  uid: string;
  tasks: readonly import('./execution.js').TeamTaskView[];
}

export interface BotSpeechSlotProps {
  locale?: string;
  call?: ConversationCall;
  disabled: boolean;
  name: string;
  room: number;
  insert(text: string): void;
}

export const TeamBotSpeech = createContext<ComponentType<BotSpeechSlotProps> | null>(null);
export const TeamDictation = createContext<ComponentType<DictationProps> | null>(null);

export const TeamVoiceCapture = createContext<StartTeamVoice>(startBrowserTeamVoice);

export function VoiceComposer({ locale, disabled, onBusy, onFile }: {
  locale: string; disabled: boolean; onBusy(busy: boolean): void; onFile(file: File): void;
}) {
  const dictation = useContext(TeamDictation);
  const t = useTeamsText(locale), capture = useContext(TeamVoiceCapture);
  const [phase, setPhase] = useState<'idle' | 'requesting' | 'recording' | 'finishing'>('idle');
  const [seconds, setSeconds] = useState(0), [problem, setProblem] = useState('');
  const active = useRef<{ abort: AbortController; session?: TeamVoiceSession; began?: number }>();
  const callbacks = useRef({ onFile, onBusy });
  callbacks.current = { onFile, onBusy };

  function cancel(update = true) {
    const current = active.current;
    active.current = undefined;
    current?.abort.abort();
    current?.session?.cancel();
    callbacks.current.onBusy(false);
    if (update) { setPhase('idle'); setSeconds(0); }
  }
  useEffect(() => {
    const hide = () => { if (document.hidden && active.current) cancel(); };
    document.addEventListener('visibilitychange', hide);
    return () => { document.removeEventListener('visibilitychange', hide); cancel(false); };
  }, []);

  async function stop() {
    const current = active.current;
    if (!current?.session) return;
    setPhase('finishing');
    try {
      const blob = await current.session.stop();
      if (active.current !== current) return;
      if (blob.size <= 44) throw new Error('empty');
      const stamp = new Date().toISOString().slice(0, 19).replace(/:/g, '-');
      callbacks.current.onFile(new File([blob], `${t('teams_media_voice')} ${stamp}.wav`, { type: 'audio/wav' }));
    } catch {
      if (active.current === current) setProblem(t('teams_media_record_failed'));
    } finally {
      if (active.current === current) cancel();
    }
  }

  useEffect(() => {
    if (phase !== 'recording') return;
    const timer = setInterval(() => {
      const began = active.current?.began;
      if (began === undefined) return;
      const elapsed = Math.floor((performance.now() - began) / 1000);
      setSeconds(Math.min(VOICE_SECONDS, elapsed));
      if (elapsed >= VOICE_SECONDS) { clearInterval(timer); void stop(); }
    }, 125);
    return () => clearInterval(timer);
  }, [phase]);

  async function start() {
    if (active.current) return;
    const current = { abort: new AbortController() };
    active.current = current;
    setProblem(''); setPhase('requesting');
    callbacks.current.onBusy(true);
    try {
      const session = await capture(current.abort.signal);
      if (active.current !== current) { session.cancel(); return; }
      active.current = { ...current, session, began: performance.now() };
      setSeconds(0); setPhase('recording');
    } catch (error) {
      if (active.current !== current) return;
      setProblem(error instanceof Error && ['NotAllowedError', 'PermissionDeniedError', 'permission_denied'].includes(error.name === 'Error' ? error.message : error.name)
        ? t('teams_media_mic_denied') : t('teams_media_record_failed'));
      cancel();
    }
  }
  const label = phase === 'recording' ? t('teams_media_stop') : t('teams_media_record');
  return <div className="tw-voice-composer">
    {phase !== 'idle' && <button type="button" className="tw-icon-btn" aria-label={t('common_cancel')} title={t('common_cancel')} onClick={() => cancel()}><Icon name="x" /></button>}
    {phase === 'recording' && <><Icon name="waveform" /><span className="tw-voice-time">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</span></>}
    <button type="button" className="tw-icon-btn" data-recording={phase === 'recording' || undefined}
      aria-label={label} title={label} aria-pressed={phase === 'recording'}
      disabled={phase === 'requesting' || phase === 'finishing' || (disabled && phase === 'idle')}
      onClick={() => phase === 'recording' ? void stop() : void start()}>
      <Icon name={phase === 'recording' ? 'stop' : dictation ? 'waveform' : 'mic'} size={18} />
    </button>
    {problem && <span className="tw-media-error" role="alert">{problem}</span>}
  </div>;
}
