import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { mediaPlayback } from '../chat-ui/mediaPlayback.js';
import type { AttachmentMediaTicket, AttachmentPresentation, MessageAttachment } from './attachments.js';
import { fileSize } from './attachments.js';
import type { ExecutionScope } from './execution.js';
import { messageErrorText } from './errors.js';
import { useTeamsText } from './i18n.js';
import { mediaFrame, mediaTime, voicePresentation, WAVEFORM_BARS } from './media-presentation.js';
import type { MessageApi } from './messages.js';
import { Icon } from './ui';

type Api = Pick<MessageApi, 'messages'>;
const tickets = new WeakMap<Api, Map<string, Promise<AttachmentMediaTicket>>>();
const ticketKey = (scope: ExecutionScope, file: MessageAttachment) =>
  JSON.stringify([scope.teamId, scope.generation, file.attachmentId, file.sha256]);

export function forgetMediaTicket(api: Api, scope: ExecutionScope, file: MessageAttachment): void {
  tickets.get(api)?.delete(ticketKey(scope, file));
}

async function attachmentTicket(api: Api, scope: ExecutionScope, file: MessageAttachment): Promise<AttachmentMediaTicket> {
  let cache = tickets.get(api);
  if (!cache) { cache = new Map(); tickets.set(api, cache); }
  const key = ticketKey(scope, file);
  const previous = cache.get(key);
  if (previous) {
    const ticket = await previous;
    if (ticket.expiresAt > Date.now() + 20_000) {
      if (cache.get(key) === previous) { cache.delete(key); cache.set(key, previous); }
      return ticket;
    }
    if (cache.get(key) !== previous) return attachmentTicket(api, scope, file);
    cache.delete(key);
  }
  const request = api.messages<AttachmentMediaTicket>({ ...scope, action: 'openAttachmentMedia', attachmentId: file.attachmentId });
  cache.set(key, request);
  while (cache.size > 40) cache.delete(cache.keys().next().value!);
  try { return await request; }
  catch (error) {
    if (cache.get(key) === request) cache.delete(key);
    throw error;
  }
}

function useNearPreview(ref: RefObject<HTMLElement>, load: () => void) {
  const latest = useRef(load);
  latest.current = load;
  useEffect(() => {
    const target = ref.current;
    if (!target) return;
    if (typeof IntersectionObserver === 'undefined') { latest.current(); return; }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { observer.disconnect(); latest.current(); }
    }, { root: target.closest('.tw-stream'), rootMargin: '120px 0px' });
    observer.observe(target);
    return () => observer.disconnect();
  }, [ref]);
}

export function PictureSlot({ name, url, presentation, tile, label, loading, onClick }: {
  name: string; url: string; presentation?: AttachmentPresentation; tile?: boolean; label?: string; loading?: boolean; onClick?(): void;
}) {
  const frame = mediaFrame(presentation, false);
  const style = tile ? undefined : { width: frame.width, aspectRatio: `${frame.width} / ${frame.height}` };
  const contents = url ? <img src={url} alt={name} />
    : loading ? <span className="tw-media-spinner" aria-hidden="true" /> : <Icon name="image" size={24} />;
  return onClick
    ? <button type="button" className="tw-media-frame tw-file-picture" style={style} aria-label={label} aria-busy={loading || undefined} onClick={onClick}>{contents}</button>
    : <div className="tw-media-frame" style={style}>{contents}</div>;
}

interface MediaSource { url: string; expiresAt?: number; presentation?: AttachmentPresentation; poster?: string }
const usableSource = (source?: MediaSource): source is MediaSource =>
  !!source && (source.expiresAt === undefined || source.expiresAt > Date.now() + 20_000);

function discardPlayer(player: HTMLMediaElement | null) {
  player?.pause();
  if (player?.getAttribute('src')) {
    player.removeAttribute('src');
    player.load();
  }
}
interface PlayerProps {
  name: string;
  locale: string;
  presentation?: AttachmentPresentation;
  preview?: MediaSource;
  open(): Promise<MediaSource>;
  onFailure?(): void;
  describe?(error: unknown): string;
}

function VideoSlot({ name, locale, presentation, preview, open, onFailure, describe }: PlayerProps) {
  const t = useTeamsText(locale), frame = mediaFrame(presentation, true);
  const video = useRef<HTMLVideoElement>(null), owner = useRef({}), active = useRef(false);
  const resumeAt = useRef(0);
  const [controls, setControls] = useState(false), [busy, setBusy] = useState(false);
  const [frameReady, setFrameReady] = useState(false), [error, setError] = useState('');
  const [duration, setDuration] = useState(presentation?.durationMs ?? 0);
  useEffect(() => {
    if (controls) video.current?.focus({ preventScroll: true });
  }, [controls]);

  useEffect(() => {
    const player = video.current, identity = owner.current;
    return () => { active.current = false; discardPlayer(player); mediaPlayback.release(identity); };
  }, []);

  // Older messages have no uploaded still. Use the first frame of the same range-backed resource.
  useEffect(() => {
    const player = video.current;
    if (player && preview && !preview.poster && !active.current && !player.getAttribute('src')) {
      player.preload = 'metadata';
      player.src = preview.url;
    }
  }, [preview]);

  const relinquish = () => { video.current?.pause(); setBusy(false); };
  const fail = (cause?: unknown) => {
    active.current = false;
    mediaPlayback.release(owner.current);
    setBusy(false);
    setControls(false);
    setFrameReady(false);
    setError(cause && describe ? describe(cause) : t('teams_media_play_failed'));
    onFailure?.();
  };
  async function play() {
    const player = video.current;
    if (!player) return;
    const identity = owner.current;
    mediaPlayback.claim(identity, relinquish);
    setBusy(true);
    setError('');
    try {
      const source = !error && usableSource(preview) ? preview : await open();
      if (!mediaPlayback.owns(identity) || video.current !== player) return;
      active.current = true;
      setControls(true);
      player.preload = 'auto';
      if (player.getAttribute('src') !== source.url || player.error) player.src = source.url;
      const playing = player.play();
      try { await playing; }
      catch (cause) {
        if (!mediaPlayback.owns(identity)) return;
        if (cause instanceof DOMException && cause.name === 'NotAllowedError') mediaPlayback.release(identity);
        else if (!(cause instanceof DOMException && cause.name === 'AbortError')) fail();
      }
    } catch (cause) { if (mediaPlayback.owns(identity)) fail(cause); }
    finally { if (video.current === player) setBusy(false); }
  }

  return <div className="tw-media-frame tw-video-frame" data-playing={controls || undefined}
    style={{ width: frame.width, aspectRatio: `${frame.width} / ${frame.height}` }}>
    {preview?.poster && <img className="tw-video-poster" src={`data:image/jpeg;base64,${preview.poster}`} alt="" />}
    <video ref={video} className="tw-video-player" data-visible={frameReady || controls || undefined}
      width={frame.width} height={frame.height} playsInline controls={controls} preload="none" aria-label={name}
      tabIndex={controls ? 0 : -1} aria-hidden={controls ? undefined : true}
      onLoadedMetadata={event => {
        const player = event.currentTarget;
        if (Number.isFinite(player.duration)) setDuration(Math.round(player.duration * 1000));
        if (active.current && resumeAt.current > 0 && player.duration > resumeAt.current) player.currentTime = resumeAt.current;
        else if (!active.current && player.currentTime === 0 && player.duration > 0) player.currentTime = Math.min(0.01, player.duration / 2);
      }}
      onLoadedData={() => setFrameReady(true)} onSeeked={() => setFrameReady(true)}
      onPlay={event => { if (!event.currentTarget.paused) mediaPlayback.claim(owner.current, relinquish); }}
      onPause={event => { if (event.currentTarget.paused) mediaPlayback.release(owner.current); }}
      onTimeUpdate={event => { if (active.current && !event.currentTarget.ended) resumeAt.current = event.currentTarget.currentTime; }}
      onEnded={() => { resumeAt.current = 0; mediaPlayback.release(owner.current); }}
      onError={() => { if (active.current) fail(); }} />
    {!controls && <button type="button" className="tw-video-play" disabled={busy} onClick={() => void play()}
      aria-label={`${t(error ? 'common_retry' : 'teams_media_play')} · ${name}`}>
      <span className="tw-media-circle">{busy ? <span className="tw-media-spinner" /> : <Icon name="mediaPlay" size={24} />}</span>
      {duration > 0 && <span className="tw-video-duration">{mediaTime(duration)}</span>}
    </button>}
    {error && <span className="tw-media-overlay-error" role="alert">{error}</span>}
  </div>;
}

const emptyWaveform = Array<number>(WAVEFORM_BARS).fill(0);
function VoiceSlot({ name, locale, presentation, preview, open, onFailure, describe }: PlayerProps) {
  const t = useTeamsText(locale);
  const audio = useRef<HTMLAudioElement>(null), owner = useRef({}), seekAt = useRef<number>();
  const [playing, setPlaying] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [elapsed, setElapsed] = useState(0), [duration, setDuration] = useState(0);
  const sourceRef = useRef<MediaSource>();
  const [opened, setOpened] = useState<AttachmentPresentation>();
  const info = presentation ?? opened ?? preview?.presentation;
  const length = duration || info?.durationMs || 0;
  const samples = info?.waveform?.length === WAVEFORM_BARS ? info.waveform : emptyWaveform;

  useEffect(() => {
    const player = audio.current, identity = owner.current;
    return () => { discardPlayer(player); mediaPlayback.release(identity); };
  }, []);

  const pause = () => { audio.current?.pause(); setPlaying(false); setBusy(false); };
  const failed = (cause?: unknown) => {
    pause();
    mediaPlayback.release(owner.current);
    setError(cause && describe ? describe(cause) : t('teams_media_play_failed'));
    sourceRef.current = undefined;
    onFailure?.();
  };
  async function toggle() {
    const player = audio.current;
    if (!player) return;
    if (!player.paused) { pause(); return; }
    const identity = owner.current;
    mediaPlayback.claim(identity, pause);
    setBusy(true);
    setError('');
    try {
      const ready = sourceRef.current ?? preview;
      const source = !error && usableSource(ready) ? ready : await open();
      if (!mediaPlayback.owns(identity) || audio.current !== player) return;
      sourceRef.current = source;
      setOpened(source.presentation);
      if (player.getAttribute('src') !== source.url || player.error) {
        seekAt.current ??= elapsed / 1000;
        player.src = source.url;
      }
      if (player.ended) { seekAt.current = undefined; player.currentTime = 0; }
      await player.play();
    } catch (cause) {
      if (!mediaPlayback.owns(identity) || audio.current !== player) return;
      if (cause instanceof DOMException && cause.name === 'NotAllowedError') mediaPlayback.release(identity);
      else failed(cause);
    }
    finally { if (audio.current === player) setBusy(false); }
  }

  return <div className="tw-voice-card">
    <audio ref={audio} preload="none"
      onPlay={() => setPlaying(true)} onPause={event => {
        if (!event.currentTarget.paused) return;
        setPlaying(false); mediaPlayback.release(owner.current);
      }}
      onEnded={() => { setPlaying(false); setElapsed(0); mediaPlayback.release(owner.current); }}
      onTimeUpdate={event => { if (!event.currentTarget.ended) setElapsed(Math.round(event.currentTarget.currentTime * 1000)); }}
      onLoadedMetadata={event => {
        const player = event.currentTarget;
        if (!Number.isFinite(player.duration)) return;
        setDuration(Math.round(player.duration * 1000));
        if (seekAt.current !== undefined) { player.currentTime = Math.min(seekAt.current, player.duration); seekAt.current = undefined; }
      }}
      onError={() => failed()} />
    <button className="tw-voice-play" type="button" disabled={busy} onClick={() => void toggle()}
      aria-label={`${t(error ? 'common_retry' : playing ? 'teams_media_pause' : 'teams_media_play')} · ${name}`}>
      {busy ? <span className="tw-media-spinner" /> : <Icon name={playing ? 'mediaPause' : 'mediaPlay'} size={22} />}
    </button>
    <div className="tw-voice-track">
      <div className="tw-voice-wave" aria-hidden="true">
        {samples.map((level, index) => <i key={index} data-elapsed={length > 0 && (index + 1) / WAVEFORM_BARS <= elapsed / length || undefined}
          style={{ height: 2 + 20 * Math.max(0, Math.min(31, level)) / 31 }} />)}
      </div>
      <span className="tw-voice-time">{mediaTime(elapsed || length)}</span>
      <input className="tw-voice-scrubber" type="range" aria-label={`${t('teams_media_progress')} · ${name}`} min={0} max={length || 1}
        value={Math.min(elapsed, length)} step={100} aria-valuetext={mediaTime(elapsed)} disabled={!length}
        onChange={event => {
          const ms = Number(event.target.value), player = audio.current;
          setElapsed(ms);
          if (player && player.readyState > 0) player.currentTime = ms / 1000;
          else seekAt.current = ms / 1000;
        }} />
    </div>
    {error && <span className="tw-media-overlay-error" role="alert">{error}</span>}
  </div>;
}

export function DraftMedia({ file, mime, name, locale }: { file: Blob; mime: string; name: string; locale: string }) {
  const [source, setSource] = useState<MediaSource>();
  useEffect(() => {
    const url = URL.createObjectURL(file);
    let active = true;
    setSource({ url });
    if (mime === 'audio/wav') {
      void file.arrayBuffer().then(bytes => {
        if (active) setSource({ url, presentation: voicePresentation(bytes) });
      }).catch(() => undefined);
    }
    return () => { active = false; URL.revokeObjectURL(url); };
  }, [file, mime]);
  const open = async () => {
    if (!source) throw new Error('ATTACHMENT_UNREADABLE');
    return source;
  };
  if (mime === 'audio/wav') return <VoiceSlot name={name} locale={locale} preview={source} open={open} />;
  if (mime === 'video/mp4') return <VideoSlot name={name} locale={locale} preview={source} open={open} />;
  return <PictureSlot name={name} url={source?.url ?? ''} />;
}

export function ReceivedMedia({ api, scope, file, locale, children }: {
  api: Api; scope: ExecutionScope; file: MessageAttachment; locale: string; children: ReactNode;
}) {
  const ref = useRef<HTMLLIElement>(null);
  const [preview, setPreview] = useState<MediaSource>();
  const mounted = useRef(true);
  const video = file.mime === 'video/mp4';
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const open = () => attachmentTicket(api, scope, file);
  useNearPreview(ref, () => {
    void open().then(source => { if (mounted.current) setPreview(source); }).catch(() => undefined);
  });
  const Player = video ? VideoSlot : VoiceSlot;
  return <li ref={ref} className="tw-media-attachment" data-kind={video ? 'video' : 'audio'}>
    <Player name={file.name} locale={locale} presentation={file.presentation} preview={preview} open={open}
      onFailure={() => forgetMediaTicket(api, scope, file)}
      describe={error => messageErrorText(error instanceof Error ? error.message : 'ATTACHMENT_UNREADABLE', locale)} />
    <span className="tw-media-actions"><small>{fileSize(file.byteLength, locale)}</small>{children}</span>
  </li>;
}
