import { VoicePlayback } from './VoicePlayback.js';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MAX_SOURCE_BYTES, planWave, recognizeParts, speechTime, type SpeechInputApi, type SpeechProgress } from './voice-input';
import type { StartTeamVoice, TeamVoiceSession } from './voice-capture';
import { DirectVoiceCall, initialCall, type CallState } from './direct-voice';
import type { DirectVoicePort } from './direct-voice';
import { LiveBotCall, type LiveWire, type Offer, type LiveState } from './live-voice';

export interface SpeechToolsProps<T> {
  tr(key: string, ...args: string[]): string;
  theme: { text: string; surface: string; accent: string; accent2?: string; windowBg?: string; danger?: string };
  busy?: boolean;
  bind(api: SpeechInputApi, target: () => T | undefined): { port: DirectVoicePort; refresh(): void };

  api: SpeechInputApi;
  disabled: boolean;
  record: StartTeamVoice;
  name: string;
  room?: number;
  call?: T;
  playbackWarning?(call: T): string | undefined;
  raw?: LiveWire;
  insert(text: string): void;
}

export function BotSpeechTools<T>(props: SpeechToolsProps<T>) {
  const { tr } = props;
  const [open, setOpen] = useState(false);
  const label = tr('bots_input_title');
  return <>
    <button type="button" className="composer-icon-action bot-speech-trigger" disabled={props.disabled}
      title={label} aria-label={label} aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
        <path d="M2 10v4m4-8v12m4-15v18m4-14v10m4-8v6m4-5v4" />
      </svg>
    </button>
    {open && createPortal(<SpeechDialog {...props} close={() => setOpen(false)} />, document.body)}
  </>;
}

function SpeechDialog<T>({ raw, tr, theme: t, busy: blocked, bind, api, disabled, name, room, call, playbackWarning, insert, record, close }: SpeechToolsProps<T> & { close(): void }) {
  const modal = useRef<HTMLDialogElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const target = useRef(call);
  target.current = call;
  const connection = useRef<{ session: DirectVoiceCall; refresh(): void; current(): boolean }>();
  const [state, setState] = useState<CallState>();
  const rawCall = useRef<LiveBotCall>();
  const [rawState,setRawState] = useState<LiveState>();
  const [destination,setDestination] = useState<Offer>();
  const [checked,setChecked] = useState(false);
  const rawWire=useRef(raw);
  useEffect(() => {
    const wire=rawWire.current;
    if (!wire) return;
    let active=true;
    const call=new LiveBotCall(wire, value=>{ if (active) setRawState(value); });
    rawCall.current=call;
    void call.probe().then(offer=>{ if (active) setDestination(offer); }).catch(()=>{}).finally(()=>{ if (active) setChecked(true); });
    return () => { active=false; if (call.started) void call.stop(); };
  }, []);
  useEffect(() => {
    if (disabled && rawCall.current?.started) void rawCall.current.stop('disconnected');
  }, [disabled]);
  const [utterance, setUtterance] = useState('');
  const sessionDraft = useRef('');
  const [confirmStop, setConfirmStop] = useState(false);
  const [minimized, setMinimized] = useState(false);
  function startCall() {
    if (!call || busy || blocked || connection.current) return;
    const binding = bind(api, () => target.current);
    const session: DirectVoiceCall = new DirectVoiceCall(binding.port, next => {
      if (connection.current?.session !== session) return;
      setState(next);
      if (next.phase !== 'review') setUtterance('');
      else if (next.draft !== sessionDraft.current) setUtterance(next.draft);
      sessionDraft.current = next.draft;
      if (next.task === 'idle') setConfirmStop(false);
    });
    connection.current = { session, refresh: binding.refresh, current: binding.port.current };
    setState(initialCall);
    void session.start();
  }
  const session = connection.current?.session;
  const playbackProblem = (call ? playbackWarning?.(call) : undefined) ?? state?.playbackProblem;
  useLayoutEffect(() => {
    const binding = connection.current;
    if (!binding || ['ended','unconfirmed','stopping'].includes(binding.session.snapshot.phase)) return;
    if (!call || disabled || !binding.current()) { void binding.session.hangup('disconnected'); return; }
    binding.refresh();
  }, [call, disabled]);
  function disconnect() {
    const binding = connection.current;
    if (binding) void binding.session.hangup();
    connection.current = undefined;
  }
  const [source, setSource] = useState<{ url: string; title: string }>();
  const [parts, setParts] = useState<SpeechProgress[]>([]);
  const [text, setText] = useState<string>();
  const [selection, setSelection] = useState('');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const [recording, setRecording] = useState(false);
  const [retry, setRetry] = useState(0);
  const context = useRef<{ id: string; abort: AbortController; bytes?: Uint8Array<ArrayBuffer>; url?: string;
    session?: TeamVoiceSession; timer?: number; attempts: number; rows: SpeechProgress[] }>();
  function release() {
    const current = context.current;
    context.current = undefined;
    if (!current) return;
    current.abort.abort();
    current.session?.cancel();
    if (current.url) URL.revokeObjectURL(current.url);
    window.clearTimeout(current.timer);
    current.bytes?.fill(0);
    void api({ action: 'close', id: current.id }).catch(() => {});
  }
  function reset() {
    release();
    setParts([]); setText(undefined); setSelection(''); setSource(undefined);
    setBusy(false); setRetry(0); setRecording(false); setProblem('');
  }
  useEffect(() => {
    const node = modal.current!;
    node.showModal();
    const hidden = () => {
      if (!document.hidden) return;
      if (rawCall.current?.started) void rawCall.current.stop('disconnected');
      else if (connection.current) void connection.current.session.hangup('disconnected');
      else { release(); close(); }
    };
    document.addEventListener('visibilitychange', hidden);
    return () => { document.removeEventListener('visibilitychange', hidden); disconnect(); release(); node.close(); };
  }, []);
  useEffect(() => { if (disabled && !connection.current && !rawCall.current?.started) { release(); close(); } }, [disabled]);
  function begin() {
    reset();
    setBusy(true);
    const current: NonNullable<typeof context.current> = { id: crypto.randomUUID(), abort: new AbortController(), rows: [], attempts: 0 };
    context.current = current;
    return current;
  }
  async function load(blob: Blob, title: string, current = begin()) {
    try {
      if (blob.size > MAX_SOURCE_BYTES) throw new Error();
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (current.abort.signal.aborted) { bytes.fill(0); return; }
      current.bytes = bytes;
      const wave = planWave(bytes);
      current.rows = wave.parts.map(part => ({ ...part, state: 'waiting' }));
      current.url = URL.createObjectURL(blob);
      setSource({ url: current.url, title: title + ' · ' + speechTime(wave.durationMs) });
      setParts(current.rows); setBusy(false);
    } catch {
      if (context.current === current) { reset(); setProblem(tr('bots_input_invalid')); }
    }
  }
  async function stopCapture() {
    const current = context.current;
    const session = current?.session;
    if (!session || !current) return;
    current.session = undefined;
    window.clearTimeout(current.timer); setRecording(false);
    try {
      const blob = await session.stop();
      if (context.current === current) await load(blob, tr('audio_recorded_message'), current);
    } catch { if (context.current === current) { reset(); setProblem(tr('bots_input_invalid')); } }
  }
  async function capture() {
    const current = begin();
    try {
      const session = await record(current.abort.signal);
      if (context.current !== current) { session.cancel(); return; }
      current.session = session;
      current.timer = window.setTimeout(() => void stopCapture(), 59000);
      setRecording(true);
    } catch { if (context.current === current) { reset(); setProblem(tr('bots_input_denied')); } }
  }
  async function transcribe() {
    const job = context.current;
    if (!job || busy || job.attempts >= 3) return;
    setBusy(true); setProblem('');
    try {
      modal.current?.querySelector('audio')?.pause();
      if (!job.attempts) {
        const allowed = await api({ action: 'file', id: job.id, bytes: job.bytes! });
        job.abort.signal.throwIfAborted();
        if (allowed.status !== 'allowed') throw new Error();
        job.bytes?.fill(0); job.bytes = undefined;
      }
      job.attempts++;
      const transcript = await recognizeParts(api, job.id, job.rows, job.abort.signal, setParts);
      if (context.current !== job) return;
      if (transcript) { setText(transcript); setRetry(0); }
      else { setProblem(tr('bots_input_failed')); setRetry(job.attempts); }
    } catch {
      if (context.current === job) { reset(); setProblem(tr('bots_input_denied')); }
    } finally { if (context.current === job) setBusy(false); }
  }
  const fits = (body: string) => room === undefined || new TextEncoder().encode(body).length <= room;
  const ready = text && !fits(text) ? selection : text;
  const duration = parts[parts.length - 1]?.endMs;
  const done = parts.filter(part => part.state === 'done').length;
  const visiblePhase = rawState?.phase ?? state?.phase;
  const accountNotice = rawState?.accountIssue && tr('desktop_flow_cloud_' + rawState.accountIssue);
  const leave = () => {
    if (rawState && rawState.phase!=='ended') { void rawCall.current?.stop(); return; }
    if (session && state?.phase !== 'ended') {
      void session.hangup();
      if (!session.waitingForPermission) return;
    }
    // A modal makes the underlying rich-text editor inert. Restore focus
    // before the caller inserts the reviewed text through its normal edit path.
    modal.current?.close();
    release(); close();
  };
  // Both surfaces are portaled outside the workspace that supplies the Teams palette.
  const speechStyle = {
    color: t.text, background: t.surface, '--bot-accent': t.accent2 ?? t.accent,
    '--bot-on-accent': t.windowBg, '--bot-danger': t.danger,
  } as React.CSSProperties;
  return <>
    {minimized && <div className="bot-call-compact" style={speechStyle}>
      <button type="button" onClick={() => { rawCall.current?.showChat(false); setMinimized(false); modal.current?.showModal(); }}>
        {name} · {tr(visiblePhase && ['ended', 'unconfirmed', 'stopping'].includes(visiblePhase)
          ? 'bots_input_' + visiblePhase : 'bots_input_muted')}
      </button>
      {accountNotice && <span role="alert">{accountNotice}</span>}
      <button type="button" data-hangup={visiblePhase !== 'ended'} onClick={leave}>
        {tr(visiblePhase === 'ended' ? 'common_close' : 'bots_input_hangup')}
      </button>
    </div>}
    <dialog ref={modal} className="bot-speech-dialog" onCancel={event => { event.preventDefault(); leave(); }}
    aria-label={tr('bots_input_title')} style={speechStyle}>
    <header><strong>{tr('bots_input_title')}</strong><span>{name}</span>
      <button type="button" onClick={leave} aria-label={tr('common_close')}>×</button></header>
    {rawState && <section className="bot-call" data-phase={rawState.phase}>
      <h3 role="status"><span className="bot-call-indicator" />{destination?.model} · {tr('bots_input_' + (
        rawState.phase==='connecting' && destination?.from ? 'pending_move' :
        rawState.phase==='listening' && rawState.muted ? 'muted' : rawState.phase))}</h3>
      {accountNotice && <p role="alert">{accountNotice}</p>}
      {rawState.issue && <p role="alert">{tr('bots_input_'+rawState.issue)}</p>}
      {['speaking','listening'].includes(rawState.phase) && <button type="button" onClick={() => {
        rawCall.current?.showChat(true);
        setMinimized(true);
        modal.current?.close();
      }}>{tr('bots_input_approvalOpen')}</button>}
      {rawState.offer && <><p>{tr('bots_input_move_hint')} · {rawState.offer.device}</p>
        <button type="button" onClick={()=>void rawCall.current?.stop(undefined,rawState.offer!.request)}>{tr('bots_input_move')}</button></>}
      {rawState.phase==='speaking' && <>
        <small>{tr(rawState.duplex && !rawState.muted ? 'bots_input_duplex':'bots_input_half')}</small>
        <button type="button" onClick={()=>rawCall.current?.interrupt()}>{tr('bots_input_interrupt')}</button></>}
      <div className="bot-speech-actions">
        {['speaking','listening'].includes(rawState.phase) && <button type="button"
          onClick={()=>rawCall.current?.mute(!rawState.muted)}>{tr(rawState.muted ? 'bots_input_unmute':'bots_input_mute')}</button>}
        <button type="button" className="hangup" disabled={rawState.phase==='stopping'} onClick={leave}>
          {tr(rawState.phase==='ended' ? 'bots_input_back':'bots_input_hangup')}</button>
      </div>
    </section>}
    {!rawState && !source && !busy && !state && destination && <section>
      <h3>{tr('bots_input_raw')} · {destination.model}</h3>
      {destination.from && <strong>{destination.from}</strong>}
      <p>{tr('bots_input_raw_hint')}</p>
      <button type="button" disabled={disabled || blocked} onClick={()=>void rawCall.current?.start(destination)}>
        {tr(destination.from ? 'bots_input_take':'bots_input_raw_go')}</button>
    </section>}
    {raw && checked && !destination && !busy && !state && !source && <small>{tr('bots_input_raw_unavailable')}</small>}
    {!rawState && call && !source && !busy && !state && <section>
      <h3>{tr('bots_input_call')}</h3>
      {playbackProblem && <p role="alert"><bdi>{playbackProblem}</bdi></p>}
      <p>{tr('bots_input_call_hint')}</p>
      <div className="bot-speech-actions">
        <button type="button" className="primary" disabled={disabled || blocked}
          onClick={startCall}>{tr('bots_input_connect')}</button>
      </div>
    </section>}
    {state && session && <section className="bot-call" data-phase={state.phase}>
      <h3 role="status"><span className="bot-call-indicator" />{tr('bots_input_' + (state.muted && state.phase === 'listening' ? 'muted' : state.phase))}</h3>
      {state.task !== 'idle' && state.phase !== 'ended' && <strong>{tr('bots_input_' + state.task)}</strong>}
      {playbackProblem && <p role="alert"><bdi>{playbackProblem}</bdi></p>}
      {state.issue && !(state.issue === 'playback' && playbackProblem) && <p role="alert">{tr('bots_input_' + state.issue)}</p>}
      {state.canReplay && state.phase === 'listening' && state.task === 'idle' &&
        <button type="button" onClick={() => void session.retryPlayback()}>{tr('bots_audio_play')}</button>}
      {state.reply && <p className="bot-call-reply">{state.reply}</p>}
      {state.task === 'approval' && !['ended','stopping','unconfirmed'].includes(state.phase) && <button type="button" onClick={() => {
        session.mute(true);
        void session.interrupt();
        setMinimized(true);
        modal.current?.close();
      }}>{tr('bots_input_approvalOpen')}</button>}
      {state.phase === 'review' && <>
        <textarea rows={3} value={utterance} aria-label={tr('bots_input_review')} onChange={e => setUtterance(e.currentTarget.value)} />
        <div className="bot-speech-actions">
          <button type="button" onClick={() => session.discard()}>{tr('bots_input_discard')}</button>
          <button type="button" className="primary" disabled={disabled || state.task !== 'idle' || !utterance.trim()
            || utterance.trim().startsWith('/') || new TextEncoder().encode(utterance.trim()).length > 8192}
            onClick={() => void session.confirm(utterance)}>{tr('bots_input_confirm')}</button>
        </div>
      </>}
      {state.phase === 'capturing' && <button type="button" onClick={() => void session.finishUtterance()}>{tr('bots_input_finish')}</button>}
      {(state.phase === 'speaking' || state.task === 'rendering' || state.outputStopping) && <>
        <small>{tr(state.duplex && !state.muted ? 'bots_input_duplex' : 'bots_input_half')}</small>
        <button type="button" disabled={state.outputStopping} onClick={() => void session.interrupt()}>
          {tr(state.outputStopping ? 'bots_input_stopping' : 'bots_input_interrupt')}</button>
      </>}
      {state.phase !== 'ended' && <>
        <div className="bot-speech-actions">
          <button type="button" disabled={['connecting','stopping','unconfirmed'].includes(state.phase)}
            onClick={() => session.mute(!state.muted)}>{tr(state.muted ? 'bots_input_unmute' : 'bots_input_mute')}</button>
          <button type="button" className="hangup" disabled={state.phase === 'stopping' && !session.waitingForPermission}
            onClick={leave}>{tr('bots_input_hangup')}</button>
        </div>
        {['thinking','approval'].includes(state.task) && !['stopping','unconfirmed'].includes(state.phase)
          && <button type="button" onClick={() => {
            if (confirmStop) { setConfirmStop(false); void session.stopTask(); } else setConfirmStop(true);
          }}>{tr(confirmStop ? 'bots_input_confirmStop' : 'bots_input_stopTask')}</button>}
        <small>{tr('bots_input_call_hint')}</small>
      </>}
      {state.phase === 'ended' && <button type="button" onClick={leave}>{tr('bots_input_back')}</button>}
    </section>}
    {!rawState && !state && <section>
      <h3>{tr('bots_input_local')}</h3>
      <p>{tr('bots_input_hint')}</p>
      {!source && <>
        <div className="bot-speech-actions">
          <button type="button" disabled={busy} onClick={() => picker.current?.click()}>{tr('bots_input_pick')}</button>
          <button type="button" disabled={busy && !recording} onClick={() => recording ? void stopCapture() : void capture()}>
            {tr(recording ? 'composer_stop_recording' : 'composer_start_recording')}
          </button>
          <input ref={picker} type="file" accept="audio/wav,.wav" hidden onChange={e => {
            const file = e.currentTarget.files?.[0]; e.currentTarget.value = '';
            if (file) void load(file, file.name);
          }} />
        </div>
        <small>{tr('bots_input_limits')}</small>
      </>}
      {source && <>
        <b>{source.title}</b>
        <VoicePlayback src={source.url} preload="metadata" controls aria-label={source.title} />
        {duration && (busy || retry > 0 || text !== undefined) ? <>
          <div className="bot-speech-progress" role="status"><progress max={parts.length} value={done}/>{done} / {parts.length}</div>
          {parts.length > 1 && <ol>{parts.map(part => <li key={part.index} data-state={part.state}>
            <span>{speechTime(part.startMs)} – {speechTime(part.endMs)}</span>
            <span>{tr(part.state === 'failed' ? 'bots_input_missing' : 'bots_input_' + part.state)}</span>
          </li>)}</ol>}
        </> : null}
        {text !== undefined && <>
          <textarea aria-label={tr('bots_input_review')} rows={5} value={text}
            onChange={e => { setText(e.target.value); setSelection(''); }}
            onSelect={e => setSelection(e.currentTarget.value.slice(e.currentTarget.selectionStart, e.currentTarget.selectionEnd))} />
          {!fits(text) && <p>{tr('bots_input_selection')}</p>}
        </>}
      </>}
      {problem && <p role="alert">{problem}</p>}
      {(source || busy) && <div className="bot-speech-actions">
        <button type="button" onClick={reset}>{tr(busy ? 'common_cancel' : 'bots_input_clear')}</button>
        {text !== undefined ? <button type="button" className="primary" disabled={!ready?.trim() || !fits(ready) || disabled}
          onClick={() => { if (ready?.trim() && fits(ready) && !disabled) { leave(); insert(ready.trim()); } }}>{tr('bots_input_draft')}</button>
        : !busy && retry < 3 && <button type="button" className="primary" onClick={() => void transcribe()}>
          {tr(retry ? 'bots_input_retry' : 'bots_input_start')}</button>}
      </div>}
    </section>}
  </dialog></>;
}
