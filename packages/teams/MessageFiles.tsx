import { useEffect, useRef, useState, type ReactElement } from 'react';
import { downloadAttachment, fileSize, isImage, isMediaAttachment, type DraftFile, type MessageAttachment } from './attachments.js';
import { messageErrorText } from './errors.js';
import type { ExecutionScope } from './execution.js';
import type { MessageApi } from './messages.js';
import { Dialog, Icon } from './ui';
import { useTeamsText } from './i18n.js';

type Api = Pick<MessageApi, 'messages'>;
/** Pictures up to this size are shown without being asked for; a larger one waits for a click. */
const AUTO_PREVIEW_BYTES = 3 * 1024 * 1024;
// Bytes already read on this page, for the membership they were read under. A file is the same bytes for as long as it exists, and
// a file that was taken back is never looked up here: its message no longer offers it.
const CACHE_BYTES = 32 * 1024 * 1024, cache = new Map<string, Uint8Array>();
const cacheKey = (scope: ExecutionScope, file: MessageAttachment) => `${scope.teamId}:${scope.generation}:${file.attachmentId}`;
async function bytesOf(api: Api, scope: ExecutionScope, file: MessageAttachment): Promise<Uint8Array> {
  const key = cacheKey(scope, file), kept = cache.get(key);
  if (kept) return kept;
  const bytes = await downloadAttachment(api, scope, file);
  cache.set(key, bytes);
  let total = 0;
  for (const value of cache.values()) total += value.length;
  for (const old of cache.keys()) { if (total <= CACHE_BYTES || old === key) break; total -= cache.get(old)!.length; cache.delete(old); }
  return bytes;
}
/** Forget what this page read of a file (it was taken back). */
export const forgetAttachment = (scope: ExecutionScope, file: MessageAttachment): void => { cache.delete(cacheKey(scope, file)); };
const blobOf = (file: MessageAttachment, bytes: Uint8Array) => new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], { type: file.mime });
/** Hand a file to the browser to save under its own name. */
export function saveFile(file: MessageAttachment, bytes: Uint8Array): void {
  const url = URL.createObjectURL(blobOf(file, bytes)), link = document.createElement('a');
  link.href = url; link.download = file.name; link.rel = 'noopener';
  document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

/** The files of an unsent message: what each is, how far its upload is, and a way to take it out again. */
export function DraftFiles({ files, locale, onRemove, onRetry }: {
  files: readonly DraftFile[]; locale: string; onRemove(uploadId: string): void; onRetry(uploadId: string): void;
}): ReactElement | null {
  const t = useTeamsText(locale);
  if (!files.length) return null;
  return <ul className="tw-files tw-draft-files" aria-label={t('tw_file_to_send')}>
    {files.map(file => <li key={file.uploadId} className="tw-file" data-state={file.state}>
      <Icon name={file.mime === 'audio/wav' ? 'waveform' : file.mime === 'video/mp4' ? 'playCircle' : isImage(file) ? 'image' : 'file'} />
      <span className="tw-file-text"><b>{file.name}</b>
        <small role="status">{file.state === 'failed' ? messageErrorText(file.error ?? 'UPLOAD_FAILED', locale)
          : file.state === 'uploading' ? t('tw_file_uploading_fmt', Math.floor(file.sent / file.byteLength * 100))
          : fileSize(file.byteLength, locale)}</small>{file.voicePreview && <DraftVoicePreview file={file.voicePreview} name={file.name} />}</span>
      {file.retryable && <button type="button" className="tw-link" onClick={() => onRetry(file.uploadId)}>{t('common_retry')}</button>}
      <button type="button" className="tw-icon-btn" aria-label={t('teams_file_remove_fmt', file.name)} onClick={() => onRemove(file.uploadId)}><Icon name="x" size={12} /></button>
    </li>)}
  </ul>;
}

/**
 * The files a message carries. A picture is shown in place; any file can be saved; plain text can be read here. Every look at a
 * file asks the service, which answers only while the viewer reads the conversation. The sender can take a file back.
 */
export function MessageFiles({ api, scope, files, locale, layout, save = saveFile, onRevoke, reauthorize = false }: {
  api: Api; scope: ExecutionScope; files: readonly MessageAttachment[]; locale: string;
  layout?: 'gallery';
  /** Notice previews require a fresh attachment authorization before displaying or saving bytes. */
  reauthorize?: boolean;
  /** Test seam: where a saved file goes. */ save?(file: MessageAttachment, bytes: Uint8Array): void;
  /** Present for the sender while they may still change the conversation. */ onRevoke?(file: MessageAttachment): void;
}): ReactElement {
  const t = useTeamsText(locale);
  const renderFile = (file: MessageAttachment, tile: boolean) => {
    const key = `${scope.teamId}:${scope.generation}:${file.attachmentId}`;
    return isMediaAttachment(file) && !file.revoked
      ? <MessageMedia key={key} api={api} scope={scope} file={file} locale={locale} save={save} onRevoke={onRevoke} />
      : <MessageFile key={key} api={api} scope={scope} file={file} locale={locale} save={save} onRevoke={onRevoke} tile={tile} reauthorize={reauthorize} />;
  };
  if (layout !== 'gallery') return <ul className="tw-files" aria-label={t('remote_files')}>{files.map(file => renderFile(file, false))}</ul>;
  const groups: { pictures: boolean; files: MessageAttachment[] }[] = [];
  for (const file of files) {
    const pictures = isImage(file) && !file.revoked;
    const last = groups.at(-1);
    if (last && last.pictures === pictures) last.files.push(file);
    else groups.push({ pictures, files: [file] });
  }
  return <div className="tw-post-files">{groups.map(group => <ul key={group.files[0]!.attachmentId}
    className={group.pictures ? 'tw-post-gallery' : 'tw-files'} data-count={group.pictures ? group.files.length : undefined} aria-label={t('remote_files')}>
    {group.files.map(file => renderFile(file, group.pictures))}
  </ul>)}</div>;
}

function MessageFile({ api, scope, file, locale, save, onRevoke, tile, reauthorize }: { api: Api; scope: ExecutionScope; file: MessageAttachment; locale: string; tile: boolean; reauthorize: boolean; save(file: MessageAttachment, bytes: Uint8Array): void; onRevoke?(file: MessageAttachment): void }): ReactElement {
  const t = useTeamsText(locale);
  const picture = isImage(file) && !file.revoked;
  const [url, setUrl] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState(''), [open, setOpen] = useState(false), [text, setText] = useState<string>();
  const [wanted, setWanted] = useState(!tile && picture && file.byteLength <= AUTO_PREVIEW_BYTES);
  const [attempt, setAttempt] = useState(0);
  const tileButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const button = tileButton.current;
    if (!button || !picture || wanted || file.byteLength > AUTO_PREVIEW_BYTES) return;
    if (typeof IntersectionObserver === 'undefined') { setWanted(true); return; }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { setWanted(true); observer.disconnect(); }
    }, { root: button.closest('.tw-stream'), rootMargin: '240px 0px' });
    observer.observe(button);
    return () => observer.disconnect();
  }, [picture, tile, wanted, file.byteLength]);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const read = async <T,>(use: (bytes: Uint8Array) => T): Promise<T | undefined> => {
    setBusy(true); setError('');
    try { const bytes = await (reauthorize ? downloadAttachment(api, scope, file) : bytesOf(api, scope, file)); return alive.current ? use(bytes) : undefined; }
    catch (failure) { if (alive.current) setError(failure instanceof Error ? failure.message : 'SERVICE_UNAVAILABLE'); return undefined; }
    finally { if (alive.current) setBusy(false); }
  };
  // The picture itself, once wanted. Its object URL lives as long as this row shows it.
  useEffect(() => {
    if (!wanted || !picture) return;
    let made = '', current = true;
    void read(bytes => { if (current) { made = URL.createObjectURL(blobOf(file, bytes)); setUrl(made); } });
    return () => { current = false; if (made) URL.revokeObjectURL(made); setUrl(''); };
  // One file, one membership.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wanted, picture, attempt, file.attachmentId, scope.teamId, scope.generation]);
  useEffect(() => { if (file.revoked) forgetAttachment(scope, file); }, [file, scope]);

  if (file.revoked) return <li className="tw-file" data-state="revoked"><Icon name="file" /><span className="tw-file-text"><b>{file.name}</b><small>{t('teams_file_taken_back')}</small></span></li>;
  const size = fileSize(file.byteLength, locale);
  const actions = <>
    {file.mime === 'text/plain' ? <button type="button" disabled={busy} onClick={() => void read(bytes => { setText(new TextDecoder().decode(bytes.subarray(0, 256 * 1024))); setOpen(true); })}>{t('common_open')}</button> : null}
    <button type="button" className="tw-icon-btn" disabled={busy} aria-label={t('tw_file_save_fmt', file.name)} title={t('common_save')} onClick={() => void read(bytes => save(file, bytes))}><Icon name="download" /></button>
    {onRevoke ? <button type="button" className="tw-icon-btn tw-danger" aria-label={t('tw_file_take_back_fmt', file.name)} title={t('tw_handover_take_back')} onClick={() => { if (open) setOpen(false); onRevoke(file); }}><Icon name="trash" /></button> : null}
  </>;
  if (tile && picture) return <li className="tw-post-tile">
    <button type="button" ref={tileButton} className="tw-file-picture" aria-label={t('tw_file_view_fmt', file.name)} title={file.name}
      onClick={() => { setOpen(true); setWanted(true); if (error && !url) setAttempt(n => n + 1); }}>
      {url ? <img src={url} alt={file.name} /> : <span className="tw-post-placeholder"><Icon name="image" size={22} />
        <span>{busy ? t('teams_loading') : file.name}</span></span>}
    </button>
    {open && <Dialog title={file.name} onClose={() => setOpen(false)}>
      {url && <img className="tw-post-image-full" src={url} alt={file.name} />}
      {error ? <p role="alert">{messageErrorText(error, locale)} <button type="button" onClick={() => setAttempt(n => n + 1)}>{t('common_retry')}</button></p>
        : !url && <p role="status">{t('teams_loading')}</p>}
      <div className="tw-post-file-controls"><small>{size}</small>{actions}
        <button type="button" data-autofocus onClick={() => setOpen(false)}>{t('common_close')}</button>
      </div>
    </Dialog>}
  </li>;
  return <li className="tw-file" data-kind={picture ? 'image' : 'file'}>
    {picture && url ? <button type="button" className="tw-file-picture" aria-label={t('tw_file_view_fmt', file.name)} onClick={() => setOpen(true)}><img src={url} alt={file.name} /></button>
      : picture && !wanted ? <button type="button" className="tw-file-picture tw-file-placeholder" onClick={() => setWanted(true)}><Icon name="image" size={20} />{t('tw_file_show_picture')}</button>
      : <Icon name={picture ? 'image' : 'file'} />}
    <span className="tw-file-text"><b>{file.name}</b>
      <small role={error ? 'alert' : 'status'}>{error ? messageErrorText(error, locale) : busy ? t('teams_loading') : size}</small></span>
    <span className="tw-file-actions">{actions}</span>
    {open ? <Dialog title={file.name} onClose={() => setOpen(false)}>
      {picture ? <img className="tw-file-full" src={url} alt={file.name} /> : <pre className="tw-file-textview">{text}{file.byteLength > 256 * 1024 ? `\n${t('tw_file_truncated')}` : ''}</pre>}
    </Dialog> : null}
  </li>;
}

function DraftVoicePreview({ file, name }: { file: Blob; name: string }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const url = URL.createObjectURL(file);
    setUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return url ? <audio className="tw-media-audio" src={url} controls preload="metadata" aria-label={name} /> : null;
}

function MessageMedia({ api, scope, file, locale, save, onRevoke }: {
  api: Api; scope: ExecutionScope; file: MessageAttachment; locale: string;
  save(file: MessageAttachment, bytes: Uint8Array): void; onRevoke?(file: MessageAttachment): void;
}) {
  const t = useTeamsText(locale);
  const [url, setUrl] = useState(''), [busy, setBusy] = useState(false);
  const [error, setError] = useState(''), [expanded, setExpanded] = useState(false);
  const objectUrl = useRef('');
  const pending = useRef<AbortController>();
  const inline = useRef<HTMLVideoElement>(null);
  const full = useRef<HTMLVideoElement>(null);
  const playAt = useRef(0);
  const isVideo = file.mime === 'video/mp4';
  useEffect(() => () => {
    pending.current?.abort();
    if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
  }, []);
  async function load(download = false) {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true); setError('');
    try {
      const bytes = await downloadAttachment(api, scope, file, controller.signal);
      if (controller.signal.aborted) return;
      if (download) save(file, bytes);
      else {
        if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
        objectUrl.current = URL.createObjectURL(blobOf(file, bytes));
        setUrl(objectUrl.current);
      }
    } catch (cause) {
      if (!controller.signal.aborted) setError(messageErrorText(cause instanceof Error ? cause.message : 'ATTACHMENT_UNREADABLE', locale));
    } finally {
      if (!controller.signal.aborted) { pending.current = undefined; setBusy(false); }
    }
  }
  function resize(element: HTMLVideoElement | null, open: boolean) {
    playAt.current = element?.currentTime ?? 0;
    element?.pause();
    setExpanded(open);
  }
  return <li className="tw-media-attachment" data-kind={isVideo ? 'video' : 'audio'}>
    {url ? isVideo ? !expanded && <video className="tw-media-video" ref={inline} src={url} width={320} height={180}
      onLoadedMetadata={event => { event.currentTarget.currentTime = playAt.current; }}
      onError={() => setError(t('teams_media_play_failed'))} controls playsInline preload="metadata" aria-label={file.name} />
      : <audio className="tw-media-audio" src={url} controls preload="metadata" aria-label={file.name}
        onError={() => setError(t('teams_media_play_failed'))} />
      : <button type="button" className={isVideo ? 'tw-media-video tw-media-placeholder' : 'tw-media-placeholder'}
        onClick={() => void load()} disabled={busy} aria-label={t('tw_file_view_fmt', file.name)}>
        <Icon name={isVideo ? 'playCircle' : 'waveform'} size={20} />{busy ? t('teams_loading') : file.name}
      </button>}
    <span className="tw-media-actions">
      <small>{fileSize(file.byteLength, locale)}</small>
      {isVideo && url && <button type="button" className="tw-icon-btn" aria-label={t('tw_file_view_fmt', file.name)}
        onClick={() => resize(inline.current, true)}><Icon name="expand" /></button>}
      <button type="button" className="tw-icon-btn" disabled={busy} aria-label={t('tw_file_save_fmt', file.name)}
        onClick={() => void load(true)}><Icon name="download" /></button>
      {onRevoke && <button type="button" className="tw-icon-btn tw-danger" aria-label={t('tw_file_take_back_fmt', file.name)}
        onClick={() => { resize(full.current ?? inline.current, false); onRevoke(file); }}><Icon name="trash" /></button>}
    </span>
    {error && <small role="alert">{error}</small>}
    {expanded && <Dialog title={file.name} onClose={() => resize(full.current, false)}>
      <video className="tw-media-full" ref={full} src={url} width={640} height={360} playsInline controls
        onLoadedMetadata={event => { event.currentTarget.currentTime = playAt.current; }}
        onError={() => setError(t('teams_media_play_failed'))} aria-label={file.name} />
      {error && <small role="alert">{error}</small>}
    </Dialog>}
  </li>;
}
