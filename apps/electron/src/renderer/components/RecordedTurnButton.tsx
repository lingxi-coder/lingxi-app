import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { supportsChatVoice, checkedClip, clipSeconds, maxClipBytes, voiceReplyWave, type RecordedTurn } from '../../shared/realtimeAudio';
import type { NativeAudioApi } from '../bridge/lingxi';
import { tr } from '../i18n/locale';
import { useT } from '../theme/ThemeContext';

type Destination = Omit<RecordedTurn, 'type' | 'wav'>;

export function RecordedTurnButton({ audio, target: initial, alternate, onSend, chat: initialChat = false }: {
  audio: NativeAudioApi;
  target: Destination;
  alternate?: Destination;
  chat?: boolean;
  onSend: (turn: RecordedTurn, question: string, source: 'voice_message' | 'audio_file') => void;
}) {
  const t = useT();
  const dialog = useRef<HTMLDialogElement>(null);
  const [question, setQuestion] = useState('');
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [capturing, setCapturing] = useState(false);
  const [source, setSource] = useState<'voice_message' | 'audio_file'>('voice_message');
  const [clip, setClip] = useState<Uint8Array<ArrayBuffer>>();
  const [error, setError] = useState(false);
  const [url, setUrl] = useState('');
  const active = useRef<AbortController>();
  const finish = useRef<() => void>();
  const [reply, setReply] = useState('chat');
  const native = initialChat && supportsChatVoice(initial.model);
  const target = reply === 'voice' && alternate ? alternate : reply === 'native'
    ? { ...initial, isolated: true, chatVoice: true, question: question.trim() } : initial;
  const chat = initialChat && reply === 'chat';
  const rate = chat || target.model !== 'gpt-realtime-2.1' ? 16_000 : 24_000;

  useEffect(() => {
    if (!clip) { setUrl(''); return; }
    const src = URL.createObjectURL(new Blob([clip], { type: 'audio/wav' }));
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [clip]);

  function close() {
    active.current?.abort();
    active.current = undefined;
    finish.current = undefined;
    setCapturing(false);
    setBusy(false);
    setError(false);
    setClip(undefined);
    setUrl('');
    setQuestion('');
    setReply('chat');
    setOpen(false);
  }

  useEffect(() => {
    if (!open) return;
    const modal = dialog.current!;
    modal.showModal();
    const hidden = () => { if (document.hidden) close(); };
    document.addEventListener('visibilitychange', hidden);
    return () => {
      document.removeEventListener('visibilitychange', hidden);
      active.current?.abort();
      modal.close();
    };
  }, [open]);

  function preview(data: Uint8Array<ArrayBuffer>) {
    if (checkedClip(data).rate !== rate && !chat) throw new Error('sample rate mismatch');
    setClip(data);
  }

  async function prepare(file?: File) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    setError(false);
    setBusy(true);
    setSource(file ? 'audio_file' : 'voice_message');
    setUrl('');
    setClip(undefined);
    try {
      if (file) {
        if (file.size > maxClipBytes) throw new Error('oversize');
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (!signal.aborted) preview(bytes);
        return;
      }
      const { result } = await audio.execute({ type: 'start_recording', sample_rate_hz: rate, format: 'wav' });
      if (result.type !== 'recording_started') throw new Error('recording unavailable');
      // A permission dialog may return after the draft was closed. Drain this handle only.
      if (!signal.aborted) {
        setElapsed(0);
        setCapturing(true);
        await new Promise<void>((resolve) => {
          const done = () => {
            window.clearTimeout(timer);
            window.clearInterval(clock);
            signal.removeEventListener('abort', done);
            resolve();
          };
          const started = performance.now();
          const clock = window.setInterval(() => {
            setElapsed(Math.floor((performance.now() - started) / 1000));
          }, 250);
          const timer = window.setTimeout(done, (clipSeconds - 1) * 1000);
          signal.addEventListener('abort', done, { once: true });
          finish.current = done;
        });
        if (!signal.aborted) setCapturing(false);
      }
      const stopped = await audio.execute({ type: 'stop_recording', handle: result.handle });
      if (signal.aborted) return;
      if (stopped.result.type !== 'recording') throw new Error('missing recording');
      preview(Uint8Array.from(atob(stopped.result.audio_base64), c => c.charCodeAt(0)));
    } catch {
      if (!signal.aborted) setError(true);
    } finally {
      if (active.current === controller) {
        active.current = undefined;
        finish.current = undefined;
        setBusy(false);
        setCapturing(false);
      }
    }
  }

  const title = chat ? tr('audio_send_chat') : target.isolated ? tr('audio_native_reply') : tr('audio_send_recording');
  return <>
    <button type="button" className="composer-icon-action" title={title} aria-label={title}
      aria-haspopup="dialog" onClick={() => setOpen(true)} style={{ color: t.text }}>{chat ? '♫' : '⌄'}</button>
    {open && createPortal(<dialog ref={dialog} aria-label={title} onCancel={close}
      style={{ maxWidth: 'min(390px, 86vw)', color: t.text, background: t.surface, border: 0, borderRadius: 14, padding: 20 }}>
      {alternate || native ? <select aria-label={tr('audio_model')} value={reply}
        onChange={event => setReply(event.currentTarget.value)} disabled={busy}
        style={{ width: '100%', padding: 8, background: t.surface, color: t.text }}>
        <option value="chat">{tr('audio_send_chat')} · {initial.model}</option>
        {native && <option value="native">{tr('audio_native_reply')} · {initial.model}</option>}
        {alternate && <option value="voice" disabled={!!question.trim()}>{tr('audio_independent')} · {alternate.model}</option>}
      </select> : <strong>{title}</strong>}
      <p style={{ overflowWrap: 'anywhere' }}>{target.profileId} · {target.model}</p>
      <p style={{ color: t.text2 }}>{chat ? tr('audio_chat_disclosure') : target.isolated ? tr('audio_independent_notice') : tr('audio_recording_disclosure')}</p>
      {target.model === 'glm-4-voice' && <p style={{ color: t.text2 }}>{tr('audio_chat_no_tools')}</p>}
      <p style={{ color: t.text3 }}>WAV · PCM16 · Mono · {chat ? '16 / 24' : rate / 1000} kHz · ≤ {clipSeconds} s</p>
      {(chat || reply === "native") && <input type="text" maxLength={4096} style={{ width: '100%', padding: 8 }}
        value={question} placeholder={tr('audio_optional_question')} onChange={event => setQuestion(event.currentTarget.value)} />}
      {capturing && <p>{tr('voice_listening')} · {elapsed} s</p>}
      {clip && url && <audio controls src={url} style={{ width: '100%' }} />}
      {error && <p role="alert" style={{ color: t.danger }}>{tr('audio_clip_error')}</p>}
      {!busy && <input type="file" accept=".wav,audio/wav" aria-label="WAV" onChange={event => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (file) void prepare(file);
      }} />}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, marginTop: 16 }}>
        <button type="button" onClick={close}>{tr('common_cancel')}</button>
        <button type="button" disabled={busy && !capturing} onClick={() => capturing ? finish.current?.() : void prepare()}>
          {capturing ? tr('composer_stop_recording') : tr('composer_start_recording')}
        </button>
        {clip && <button type="button" style={{ color: t.accent }} onClick={() => {
          const wav = chat ? clip : voiceReplyWave(clip, target.model);
          close();
          onSend({ type: 'recorded_turn', ...target, wav }, question.trim(), source);
        }}>{title}</button>}
      </div>
    </dialog>, document.body)}
  </>;
}
