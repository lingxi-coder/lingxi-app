import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { VoicePicker } from '../../../../../packages/chat-ui/VoicePicker';
import { ComposerActionIcon } from '../../../../../packages/chat-ui/ComposerSurface';
import { audioGlyphs } from '../../../../../packages/chat-ui/audioGlyphs';
import type { VaultProvider } from '../../../../../packages/llm-vault/contracts';
import { browserAudio } from '../../../../../packages/teams/audio-interaction';
import { startBrowserTeamVoice, VOICE_SECONDS } from '../../../../../packages/teams/voice-capture';
import { resolveAudioRoute, type AudioProviderKind } from '../../../../electron/src/shared/generatedAudioConfiguration';
import type { LlmClient } from './client';

export function voiceFailurePanel(error: unknown): 'quota' | 'rate' | 'auth' | 'busy' | 'failed' {
  const code = (error as { code?: unknown } | null)?.code;
  switch (code) {
    case 'AUDIO_BUSY': return 'busy';
    case 'UPSTREAM_QUOTA': return 'quota';
    case 'UPSTREAM_RATE_LIMITED': return 'rate';
    case 'UPSTREAM_AUTH': return 'auth';
    default: return 'failed';
  }
}

type Choices = Record<AudioProviderKind, string>;
const defaults: Choices = { recognition: 'automatic', speech: 'automatic' };
type BrowserRecognition = {
  lang: string;
  onresult(event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }): void;
  onerror(event: { error: string }): void;
  onstart(): void;
  onend(): void;
  start(): void;
  stop(): void;
  abort(): void;
};
type Recognizer = new () => BrowserRecognition;

function browserRecognizer() {
  const browser = globalThis as typeof globalThis & { SpeechRecognition?: Recognizer; webkitSpeechRecognition?: Recognizer };
  return browser.SpeechRecognition ?? browser.webkitSpeechRecognition;
}

function readChoices(key?: string): Choices {
  if (!key) return defaults;
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (typeof saved?.recognition === 'string' && typeof saved?.speech === 'string') return saved;
  } catch { /* Settings may be unavailable in a private browser. */ }
  return defaults;
}

export function webAudioRoute(kind: AudioProviderKind, choice: string, providers: VaultProvider[], active: string | undefined,
  system: boolean, providerAvailable: boolean) {
  const explicit = choice.startsWith('provider:');
  const profileId = explicit ? choice.slice('provider:'.length) : null;
  const route = resolveAudioRoute({
    kind, preference: { source: explicit ? 'provider' : choice, offlineModelId: null,
      cloud: { binding: 'explicit_profile', profileId, modelId: null } },
    language: globalThis.navigator?.language || 'en-US', systemStatus: system ? 'available' : 'unavailable',
    offlineModels: [], sessionContext: active ? { profileId: active } : undefined,
    providerCapabilities: providers.flatMap(provider => {
      const model = provider.audio?.[kind];
      return providerAvailable && provider.webUsable && model ? [{
        kind, profileId: provider.id, providerId: provider.presetId ?? provider.id, supported: true,
        readiness: 'ready' as const, defaultModelId: model, modelIds: [model],
      }] : [];
    }),
  });
  return route.effective;
}

type Props = {
  locale: string;
  scope: string;
  uid?: string;
  client?: LlmClient;
  providers?: VaultProvider[];
  active?: string;
  disabled?: boolean;
  refresh?(): void;
  configure?(): void;
  insert(text: string): void;
};

type Operation = { release?: () => void; controller: AbortController; finish?: () => void; timer?: ReturnType<typeof setTimeout> };

function glyph(name: keyof typeof audioGlyphs) {
  return <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={audioGlyphs[name]} /></svg>;
}

function wavBase64(bytes: Uint8Array) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 16384) binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
  return btoa(binary);
}

export function useWebAudio({ locale, uid, scope, client, providers = [], active, insert, refresh, configure, disabled }: Props) {
  const t = (en: string, zh: string) => locale === 'zh' ? zh : en;
  const key = uid ? 'lingxi.agent.audio.' + uid : undefined;
  const [choices, setChoices] = useState(() => readChoices(key));
  const [panel, setPanel] = useState<'audio' | 'realtime' | ReturnType<typeof voiceFailurePanel>>();
  const [phase, setPhase] = useState<'starting' | 'recording' | 'sending' | 'playing'>();
  const [playing, setPlaying] = useState<string>();
  const current = useRef<Operation>();
  const settingsButton = useRef<HTMLButtonElement>(null);
  const dictationButton = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const closePanel = () => {
    setPanel(undefined);
    (settingsButton.current ?? dictationButton.current)?.focus();
  };
  const Recognition = browserRecognizer();
  const canRecord = typeof AudioContext !== 'undefined' && typeof AudioWorkletNode !== 'undefined' && !!globalThis.navigator?.mediaDevices?.getUserMedia;
  const resolve = (kind: AudioProviderKind) => webAudioRoute(kind, choices[kind], providers, active,
    kind === 'recognition' ? !!Recognition : !!globalThis.speechSynthesis && typeof SpeechSynthesisUtterance !== 'undefined',
    !!client?.audio && (kind === 'recognition' ? canRecord : typeof Audio !== 'undefined'));
  // All history buttons share the same route for this render. Re-evaluate
  // browser availability on the next render, not once per provider per row.
  const routes = { recognition: resolve('recognition'), speech: resolve('speech') };
  const selectedProviders = {
    recognition: providers.find(p => p.id === routes.recognition?.profileId),
    speech: providers.find(p => p.id === routes.speech?.profileId),
  };
  const binding = JSON.stringify([scope, key, disabled, active, ...(['recognition', 'speech'] as const).map(kind => {
    const p = selectedProviders[kind];
    return [choices[kind], p?.id, p?.revision, p?.generationId];
  })]);
  const stop = () => {
    const operation = current.current;
    current.current = undefined;
    clearTimeout(operation?.timer);
    operation?.controller.abort();
    operation?.release?.();
    setPhase(undefined);
    setPlaying(undefined);
  };
  useEffect(() => {
    setPanel(previous => previous === 'audio' || previous === 'realtime' ? previous : undefined);
    const hide = () => { if (document.hidden) stop(); };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', hide);
    return () => {
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', hide);
      stop();
    };
  }, [binding]);
  useEffect(() => { setChoices(readChoices(key)); setPanel(undefined); }, [key, scope]);
  const setup = (kind: NonNullable<typeof panel>) => { setPanel(kind); refresh?.(); };
  const begin = (): Operation => {
    stop(); setPanel(undefined);
    const operation = { controller: new AbortController() };
    current.current = operation;
    return operation;
  };
  const fail = (op: Operation, error?: unknown) => {
    if (current.current !== op || op.controller.signal.aborted) return;
    stop();
    setup(voiceFailurePanel(error));
  };
  const pin = (p: VaultProvider) => ({ providerId: p.id, revision: p.revision, generationId: p.generationId ?? null });
  const dictate = async () => {
    if (current.current) {
      if (phase === 'recording') current.current.finish?.();
      else stop();
      return;
    }
    if (disabled || !routes['recognition']) { setup('audio'); return; }
    const op = begin();
    const { signal } = op.controller;
    const complete = (text?: string) => {
      if (current.current !== op) return;
      if (!text?.trim()) { fail(op); return; }
      insert(text.trim());
      stop();
    };
    setPhase('starting');
    try {
      const provider = selectedProviders['recognition'];
      const seconds = provider?.audio?.recognition === 'glm-asr-2512' ? 30 : VOICE_SECONDS;
      if (provider && client?.audio) {
        const capture = await startBrowserTeamVoice(signal, seconds);
        if (signal.aborted) { capture.cancel(); return; }
        const transcribe = client.audio;
        op.finish = async () => {
          if (signal.aborted || !op.finish) return;
          op.finish = undefined; clearTimeout(op.timer); setPhase('sending');
          try {
            const wav = await (await capture.stop()).arrayBuffer();
            signal.throwIfAborted();
            const result = await transcribe({ ...pin(provider), kind: 'recognition', wav: wavBase64(new Uint8Array(wav)) }, signal);
            complete(result.text);
          } catch (error) { fail(op, error); }
        };
      } else if (Recognition && routes['recognition']?.source === 'system') {
        const release = browserAudio.acquire();
        if (!release) { fail(op, { code: 'AUDIO_BUSY' }); return; }
        op.release = release;
        const recognition = new Recognition();
        recognition.lang = navigator.language;
        let transcript = '';
        recognition.onresult = event => { transcript = Array.from(event.results, result => result[0]?.transcript ?? '').join(' '); };
        recognition.onerror = () => fail(op);
        const abort = () => {
          try { recognition.abort(); } catch { /* An ending recognizer may reject abort. */ }
        };
        recognition.onend = () => {
          signal.removeEventListener('abort', abort);
          release();
          complete(transcript);
        };
        signal.addEventListener('abort', abort, { once: true });
        op.finish = () => {
          op.finish = undefined;
          setPhase('sending');
          try { recognition.stop(); } catch (error) { fail(op, error); }
        };
        recognition.onstart = () => {
          if (current.current !== op || signal.aborted || !op.finish) return;
          setPhase('recording');
          op.timer = setTimeout(() => op.finish?.(), seconds * 1000);
        };
        recognition.start();
        // abort() requests shutdown. onend confirms that input is free.
        op.release = undefined;
        return;
      } else { fail(op); return; }
      if (signal.aborted) return;
      setPhase('recording');
      op.timer = setTimeout(() => op.finish?.(), seconds * 1000);
    } catch (error) { fail(op, error); }
  };

  const speak = async (id: string, text: string) => {
    if (playing === id) { stop(); return; }
    const output = routes['speech'];
    if (!output) { setup('audio'); return; }
    const op = begin();
    const { signal } = op.controller;
    const done = () => { if (current.current === op) stop(); };
    op.release = browserAudio.acquire();
    if (!op.release) { fail(op, { code: 'AUDIO_BUSY' }); return; }
    setPlaying(id); setPhase('playing');
    try {
      const provider = selectedProviders['speech'];
      if (provider && client?.audio) {
        const result = await client.audio({ ...pin(provider), kind: 'speech', text }, signal);
        signal.throwIfAborted();
        if (!result.mp3) { fail(op); return; }
        const url = URL.createObjectURL(new Blob([Uint8Array.from(atob(result.mp3), c => c.charCodeAt(0))], { type: 'audio/mpeg' }));
        const audio = new Audio(url);
        signal.addEventListener('abort', () => { audio.pause(); URL.revokeObjectURL(url); }, { once: true });
        audio.onended = done; audio.onerror = () => fail(op);
        await audio.play();
      } else if (output.source === 'system') {
        const utterance = new SpeechSynthesisUtterance(text);
        utterance.onend = done; utterance.onerror = () => fail(op);
        signal.addEventListener('abort', () => speechSynthesis.cancel(), { once: true });
        speechSynthesis.speak(utterance);
      } else fail(op);
    } catch (error) { fail(op, error); }
  };

  const label = phase === 'recording' ? t('Finish dictation', '结束听写') : phase ? t('Cancel audio', '取消语音') : t('Dictate', '听写');
  const input = selectedProviders['recognition'];
  const dictation = <button ref={dictationButton} type="button" className="web-voice-action" aria-label={label} title={input ? label + ' · ' + input.label : label}
      disabled={disabled} aria-pressed={!!phase} onClick={() => void dictate()}>{glyph(phase ? 'stop' : 'mic')}</button>;
  const controls = <>
    {dictation}
    <button ref={settingsButton} type="button" className="web-voice-action" aria-label={t('Realtime voice and settings', '实时语音与设置')}
      title={t('Realtime voice and settings', '实时语音与设置')} aria-expanded={!!panel} aria-controls={panel ? panelId : undefined} disabled={!!phase || disabled}
      onClick={() => panel ? setPanel(undefined) : setup('realtime')}><ComposerActionIcon action="voice" /></button>
  </>;
  const notice = panel ? <section id={panelId} className="web-voice-panel" aria-label={t('Voice & audio', '语音与音频')}
    onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); closePanel(); } }}>
    <header>
      <strong>{t('Voice & audio', '语音与音频')}</strong>
      <button type="button" autoFocus onClick={closePanel}>{t('Close', '关闭')}</button>
    </header>
    <span role="status">{panel === 'realtime' ? t('Live voice is unavailable in this browser.', '此浏览器暂不支持实时语音。')
      : panel === 'busy' ? t('Finish the current recording or playback, then try again.', '请先结束当前录音或播放，再重试。')
      : panel === 'quota' ? t('Audio quota exhausted. Check billing or choose another provider.', '语音额度已用完，请检查余额或更换服务商。')
      : panel === 'rate' ? t('Too many audio requests. Try again later.', '语音请求过于频繁，请稍后重试。')
      : panel === 'auth' ? t('Check the selected audio provider’s credentials.', '请检查所选语音服务商的凭据。')
      : panel === 'failed' ? t('Voice failed. Check permissions and the selected source.', '语音处理失败，请检查权限和所选来源。')
      : t('Voice unavailable. Refresh settings or choose another source.', '语音不可用，请刷新配置或更换语音来源。')}</span>
    {key && (['recognition', 'speech'] as const).map(kind => {
      const choicesForKind = providers.filter(p => p.webUsable && p.audio?.[kind]);
      const label = kind === 'recognition' ? t('Dictation', '听写') : t('Read aloud', '朗读');
      const selected = choices[kind];
      const effective = routes[kind];
      const provider = choicesForKind.find(p => p.id === effective?.profileId);
      const missing = selected.startsWith('provider:') && !choicesForKind.some(p => selected === 'provider:' + p.id);
      const detail = !effective ? t('Unavailable', '不可用') : selected !== 'automatic' ? null
        : provider ? [provider.label, effective.modelId].filter(Boolean).join(' · ') : t('System', '系统');
      const detailId = detail ? panelId + '-' + kind : undefined;
      return <label className="web-voice-source" data-automatic={selected === 'automatic'} key={kind}>
        <span>{label}</span>
        {detail && <small id={detailId}>{detail}</small>}
        <VoicePicker aria-label={label} aria-describedby={detailId} value={selected} onChange={event => {
          const next = { ...choices, [kind]: event.currentTarget.value };
          setChoices(next);
          try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* Session-only choice. */ }
        }}>
          <option value="automatic">{t('Automatic', '自动')}</option>
          <option value="system">{t('System', '系统')}</option>
          {choicesForKind.map(p => <option key={p.id} value={'provider:' + p.id}>{p.label} · {p.audio?.[kind]}</option>)}
          {missing && <option disabled value={selected}>{selected.slice(9) || t('Unavailable', '不可用')}</option>}
        </VoicePicker>
      </label>;
    })}
    <small>{key ? <>
      {(choices.recognition === 'automatic' || choices.speech === 'automatic') &&
        t('Automatic tries your current provider first, then the browser. ', '自动模式优先使用当前服务商，其次使用浏览器。')}
      {t('Providers receive audio or text and may charge for it.', '服务商会收到录音或文本，可能产生费用。')}
    </> : t('Refresh voice settings on the connected device. This page uses browser dictation and needs microphone access.', '请在连接的设备上刷新语音配置。此页面使用浏览器听写，需要麦克风权限。')}</small>
    {(refresh || configure) && <footer>
      {refresh && <button type="button" onClick={refresh}>{t('Refresh settings', '刷新配置')}</button>}
      {configure && <button type="button" onClick={configure}>{t('Model services', '模型服务')}</button>}
    </footer>}
  </section> : phase && phase !== 'playing' ? <div className="web-voice-panel web-voice-progress" role="status">
    <span>{phase === 'recording' ? t('Listening', '正在听写') : phase === 'sending' ? t('Transcribing', '正在转写') : t('Starting microphone', '正在启动麦克风')}
      {' · '}{input?.label ?? t('System', '系统')}</span>
    <button type="button" onClick={stop}>{t('Cancel', '取消')}</button>
  </div> : null;
  // A streaming token must not invalidate the read controls on older answers.
  const activeSpeak = useRef(speak);
  useLayoutEffect(() => { activeSpeak.current = speak; });
  const providerLabel = selectedProviders['speech']?.label;
  const readAction = useCallback((id: string, text: string) => {
    const title = playing === id ? t('Stop reading', '停止朗读') : t('Read aloud', '朗读');
    return {
      title: [title, providerLabel].filter(Boolean).join(' · '),
      playing: playing === id, disabled: !!phase && phase !== 'playing',
      toggle: () => void activeSpeak.current(id, text),
    };
  }, [locale, playing, phase, providerLabel]);
  return { controls, dictation, busy: !!phase, notice, readAction, stop };
}
