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
const EMPTY_PICTURE = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const blobOf = (file: MessageAttachment, bytes: Uint8Array<ArrayBuffer>) => new Blob([bytes], { type: file.mime });
/** Hand a file to the browser to save under its own name. */
export function saveFile(file: MessageAttachment, bytes: Uint8Array<ArrayBuffer>): void {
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
export function MessageFiles({ api, scope, files, locale, layout, save = saveFile, onRevoke }: {
  api: Api; scope: ExecutionScope; files: readonly MessageAttachment[]; locale: string;
  layout?: 'gallery';
  /** Test seam: where a saved file goes. */ save?(file: MessageAttachment, bytes: Uint8Array<ArrayBuffer>): void;
  /** Present for the sender while they may still change the conversation. */ onRevoke?(file: MessageAttachment): void;
}): ReactElement {
  const t = useTeamsText(locale);
  const renderFile = (file: MessageAttachment, tile: boolean) => {
    const key = `${scope.teamId}:${scope.generation}:${file.attachmentId}:${file.sha256}`;
    return isMediaAttachment(file) && !file.revoked
      ? <MessageMedia key={key} api={api} scope={scope} file={file} locale={locale} save={save} onRevoke={onRevoke} />
      : <MessageFile key={key} api={api} scope={scope} file={file} locale={locale} save={save} onRevoke={onRevoke} tile={tile} />;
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

function MessageFile({ api, scope, file, locale, save, onRevoke, tile }: { api: Api; scope: ExecutionScope; file: MessageAttachment; locale: string; tile: boolean; save(file: MessageAttachment, bytes: Uint8Array<ArrayBuffer>): void; onRevoke?(file: MessageAttachment): void }): ReactElement {
  const t = useTeamsText(locale);
  const picture = isImage(file) && !file.revoked;
  const automatic = file.byteLength <= AUTO_PREVIEW_BYTES;
  const [open, setOpen] = useState(false), [text, setText] = useState<string>();
  const [busy, setBusy] = useState(false), [actionError, setActionError] = useState('');
  const [url, setUrl] = useState(''), [previewBusy, setPreviewBusy] = useState(false), [previewError, setPreviewError] = useState('');
  const [near, setNear] = useState(false), [requested, setRequested] = useState(false);
  const [dimensions, setDimensions] = useState<{ width: number; height: number }>();
  const [attempt, setAttempt] = useState(0);
  const previewRow = useRef<HTMLLIElement>(null);
  useEffect(() => {
    const row = previewRow.current;
    if (!row || !picture) return;
    if (typeof IntersectionObserver === 'undefined') { setNear(true); return; }
    const observer = new IntersectionObserver(entries => setNear(entries.at(-1)?.isIntersecting === true),
      { root: row.closest('.tw-stream'), rootMargin: '240px 0px' });
    observer.observe(row);
    return () => observer.disconnect();
  }, [picture, tile]);
  const pending = useRef<AbortController>();
  useEffect(() => {
    setBusy(false);
    return () => {
      pending.current?.abort();
      pending.current = undefined;
    };
  }, [api, file.revoked]);
  const read = async <T,>(use: (bytes: Uint8Array<ArrayBuffer>) => T): Promise<T | undefined> => {
    if (pending.current) return;
    const request = new AbortController();
    pending.current = request;
    setBusy(true); setActionError('');
    try {
      const bytes = await downloadAttachment(api, scope, file, request.signal);
      if (!request.signal.aborted) return use(bytes);
    } catch (failure) {
      if (!request.signal.aborted) setActionError(failure instanceof Error ? failure.message : 'SERVICE_UNAVAILABLE');
    } finally {
      if (pending.current === request) {
        pending.current = undefined;
        setBusy(false);
      }
    }
  };
  const showingPreview = picture && (open || near && (automatic || requested));
  useEffect(() => {
    if (!showingPreview) return;
    const request = new AbortController();
    let made = '';
    setPreviewBusy(true);
    setPreviewError('');
    void downloadAttachment(api, scope, file, request.signal).then(bytes => {
      if (request.signal.aborted) return;
      made = URL.createObjectURL(blobOf(file, bytes));
      setUrl(made);
    }).catch(failure => {
      if (!request.signal.aborted) setPreviewError(failure instanceof Error ? failure.message : 'SERVICE_UNAVAILABLE');
    }).finally(() => { if (!request.signal.aborted) setPreviewBusy(false); });
    return () => {
      request.abort();
      if (made) URL.revokeObjectURL(made);
      setUrl('');
      setPreviewBusy(false);
    };
  // One file, one membership.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, showingPreview, attempt, file.attachmentId, scope.teamId, scope.generation]);

  if (file.revoked) return <li className="tw-file" data-state="revoked"><Icon name="file" /><span className="tw-file-text"><b>{file.name}</b><small>{t('teams_file_taken_back')}</small></span></li>;
  const size = fileSize(file.byteLength, locale);
  const error = actionError || previewError;
  const viewPicture = () => {
    setOpen(true);
    setRequested(true);
    if (previewError) setAttempt(n => n + 1);
  };
  // Keep the inline picture's dimensions after releasing its bytes to preserve the scroll position.
  const previewImage = (url || dimensions) && <img src={url || EMPTY_PICTURE} alt={url ? file.name : ''}
    width={dimensions?.width} height={dimensions?.height}
    style={dimensions ? { aspectRatio: `${dimensions.width} / ${dimensions.height}`, blockSize: tile ? undefined : 'auto' } : undefined}
    onLoad={url && !dimensions ? ({ currentTarget: { naturalWidth: width, naturalHeight: height } }) => {
      if (width && height) setDimensions({ width, height });
    } : undefined} />;
  const pictureStatus = previewError ? <p role="alert">{messageErrorText(previewError, locale)} <button type="button" onClick={() => setAttempt(n => n + 1)}>{t('common_retry')}</button></p>
    : !url && <p role="status">{t('teams_loading')}</p>;
  const actions = <>
    {file.mime === 'text/plain' ? <button type="button" disabled={busy} onClick={() => void read(bytes => { setText(new TextDecoder().decode(bytes.subarray(0, 256 * 1024))); setOpen(true); })}>{t('common_open')}</button> : null}
    <button type="button" className="tw-icon-btn" disabled={busy} aria-label={t('tw_file_save_fmt', file.name)} title={t('common_save')} onClick={() => void read(bytes => save(file, bytes))}><Icon name="download" /></button>
    {onRevoke ? <button type="button" className="tw-icon-btn tw-danger" aria-label={t('tw_file_take_back_fmt', file.name)} title={t('tw_handover_take_back')} onClick={() => { if (open) setOpen(false); onRevoke(file); }}><Icon name="trash" /></button> : null}
  </>;
  if (tile && picture) return <li ref={previewRow} className="tw-post-tile">
    <button type="button" className="tw-file-picture" aria-label={t('tw_file_view_fmt', file.name)} title={file.name} onClick={viewPicture}>
      {previewImage || <span className="tw-post-placeholder"><Icon name="image" size={22} />
        <span>{previewBusy ? t('teams_loading') : file.name}</span></span>}
    </button>
    {open && <Dialog title={file.name} onClose={() => setOpen(false)}>
      {url && <img className="tw-post-image-full" src={url} alt={file.name} />}
      {pictureStatus}
      {actionError && <p role="alert">{messageErrorText(actionError, locale)}</p>}
      <div className="tw-post-file-controls"><small>{size}</small>{actions}
        <button type="button" data-autofocus onClick={() => setOpen(false)}>{t('common_close')}</button>
      </div>
    </Dialog>}
  </li>;
  return <li ref={previewRow} className="tw-file" data-kind={picture ? 'image' : 'file'}>
    {picture && (previewImage || !automatic || previewError) ? <button type="button"
      className={previewImage ? 'tw-file-picture' : 'tw-file-picture tw-file-placeholder'}
      aria-label={previewImage ? t('tw_file_view_fmt', file.name) : undefined} onClick={() => {
        if (!previewImage && !automatic && !requested && near && !previewError) setRequested(true);
        else viewPicture();
      }}>{previewImage || <><Icon name="image" size={20} />{t('tw_file_show_picture')}</>}</button>
      : <Icon name={picture ? 'image' : 'file'} />}
    <span className="tw-file-text"><b>{file.name}</b>
      <small role={error ? 'alert' : 'status'}>{error ? messageErrorText(error, locale) : busy || previewBusy ? t('teams_loading') : size}</small></span>
    <span className="tw-file-actions">{actions}</span>
    {open ? <Dialog title={file.name} closeLabel={t('common_close')} onClose={() => setOpen(false)}>
      {picture ? (url ? <img className="tw-file-full" src={url} alt={file.name} /> : pictureStatus) : <pre className="tw-file-textview">{text}{file.byteLength > 256 * 1024 ? `\n${t('tw_file_truncated')}` : ''}</pre>}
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
  save(file: MessageAttachment, bytes: Uint8Array<ArrayBuffer>): void; onRevoke?(file: MessageAttachment): void;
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
