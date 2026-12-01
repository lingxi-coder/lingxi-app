import { useEffect, useRef, useState, type ReactElement } from 'react';
import { downloadAttachment, fileSize, isImage, isMediaAttachment, type DraftFile, type MessageAttachment } from './attachments.js';
import { DraftMedia, forgetMediaTicket, PictureSlot, ReceivedMedia } from './MessageMedia.js';
import { messageErrorText } from './errors.js';
import type { ExecutionScope } from './execution.js';
import type { MessageApi } from './messages.js';
import { Dialog, Icon } from './ui';
import { useTeamsText } from './i18n.js';

type Api = Pick<MessageApi, 'messages'>;
/** Pictures up to this size are shown without being asked for; a larger one waits for a click. */
const AUTO_PREVIEW_BYTES = 3 * 1024 * 1024;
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
    {files.map(file => <li key={file.uploadId} className={file.preview ? "tw-media-attachment tw-draft-media" : "tw-file"} data-state={file.state}>
      {file.preview ? <DraftMedia file={file.preview} mime={file.mime} name={file.name} locale={locale} /> : <Icon name="file" />}
      <span className="tw-media-actions"><span className="tw-file-text"><b>{file.name}</b>
        <small role="status">{file.state === 'failed' ? messageErrorText(file.error ?? 'UPLOAD_FAILED', locale)
          : file.state === 'uploading' ? t('tw_file_uploading_fmt', Math.floor(file.sent / file.byteLength * 100))
          : fileSize(file.byteLength, locale)}</small></span>
      {file.retryable && <button type="button" className="tw-link" onClick={() => onRetry(file.uploadId)}>{t('common_retry')}</button>}
      <button type="button" className="tw-icon-btn" aria-label={t('teams_file_remove_fmt', file.name)} onClick={() => onRemove(file.uploadId)}><Icon name="x" size={12} /></button></span>
    </li>)}
  </ul>;
}

/**
 * The files a message carries. Previews share a bounded cache scoped to the viewer; saving checks access through the service.
 * Plain text can be read here, and the sender can take a file back.
 */
export function MessageFiles({ api, scope, files, locale, layout, save = saveFile, onRevoke }: {
  api: Api; scope: ExecutionScope; files: readonly MessageAttachment[]; locale: string;
  layout?: 'gallery';
  /** Test seam: where a saved file goes. */ save?(file: MessageAttachment, bytes: Uint8Array<ArrayBuffer>): void;
  /** Present for the sender while they may still change the conversation. */ onRevoke?(file: MessageAttachment): void;
}): ReactElement {
  const t = useTeamsText(locale);
  useEffect(() => {
    for (const file of files) if (file.revoked) {
      forgetMediaTicket(api, scope, file);
      pictureCache.get(api)?.delete(pictureKey(scope, file));
    }
  }, [api, scope, files]);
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
    {group.files.map(file => renderFile(file, group.pictures && group.files.length > 1))}
  </ul>)}</div>;
}

function MessageFile({ api, scope, file, locale, save, onRevoke, tile }: { api: Api; scope: ExecutionScope; file: MessageAttachment; locale: string; tile: boolean; save(file: MessageAttachment, bytes: Uint8Array<ArrayBuffer>): void; onRevoke?(file: MessageAttachment): void }): ReactElement {
  const t = useTeamsText(locale);
  const picture = isImage(file) && !file.revoked;
  const [url, setUrl] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState(''), [open, setOpen] = useState(false), [text, setText] = useState<string>();
  const [wanted, setWanted] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const previewRow = useRef<HTMLLIElement>(null);
  useEffect(() => {
    const row = previewRow.current;
    if (!row || !picture || wanted || file.byteLength > AUTO_PREVIEW_BYTES) return;
    if (typeof IntersectionObserver === 'undefined') { setWanted(true); return; }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { setWanted(true); observer.disconnect(); }
    }, { root: row.closest('.tw-stream'), rootMargin: '240px 0px' });
    observer.observe(row);
    return () => observer.disconnect();
  }, [picture, tile, wanted, file.byteLength]);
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
    setBusy(true); setError('');
    try {
      const bytes = await downloadAttachment(api, scope, file, request.signal);
      if (!request.signal.aborted) return use(bytes);
    } catch (failure) {
      if (!request.signal.aborted) setError(failure instanceof Error ? failure.message : 'SERVICE_UNAVAILABLE');
    } finally {
      if (pending.current === request) {
        pending.current = undefined;
        setBusy(false);
      }
    }
  };
  const [previewError, setPreviewError] = useState('');
  useEffect(() => {
    if (!wanted || !picture) return;
    const request = new AbortController();
    let made = '';
    setPreviewError('');
    void pictureBlob(api, scope, file, request.signal).then(blob => {
      if (!request.signal.aborted) { made = URL.createObjectURL(blob); setUrl(made); }
    }).catch(failure => {
      if (!request.signal.aborted) setPreviewError(failure instanceof Error ? failure.message : 'ATTACHMENT_UNREADABLE');
    });
    return () => { request.abort(); if (made) URL.revokeObjectURL(made); };
    // MessageFiles keys each row by membership and immutable file content.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, wanted, picture, attempt]);

  if (file.revoked) return <li className="tw-file" data-state="revoked"><Icon name="file" /><span className="tw-file-text"><b>{file.name}</b><small>{t('teams_file_taken_back')}</small></span></li>;
  const size = fileSize(file.byteLength, locale);
  const actions = <>
    {file.mime === 'text/plain' ? <button type="button" disabled={busy} onClick={() => void read(bytes => { setText(new TextDecoder().decode(bytes.subarray(0, 256 * 1024))); setOpen(true); })}>{t('common_open')}</button> : null}
    <button type="button" className="tw-icon-btn" disabled={busy} aria-label={t('tw_file_save_fmt', file.name)} title={t('common_save')} onClick={() => void read(bytes => save(file, bytes))}><Icon name="download" /></button>
    {onRevoke ? <button type="button" className="tw-icon-btn tw-danger" aria-label={t('tw_file_take_back_fmt', file.name)} title={t('tw_handover_take_back')} onClick={() => { if (open) setOpen(false); onRevoke(file); }}><Icon name="trash" /></button> : null}
  </>;
  if (picture) {
    const load = () => { setOpen(true); setWanted(true); if (previewError) setAttempt(n => n + 1); };
    return <li ref={previewRow} className={tile ? "tw-post-tile" : "tw-media-attachment"} data-kind="image">
      <PictureSlot name={file.name} url={url} presentation={file.presentation} tile={tile}
        label={t('tw_file_view_fmt', file.name)} loading={wanted && !url && !previewError} onClick={load} />
      {!tile && <span className="tw-media-actions"><b className="tw-media-filename" title={file.name}>{file.name}</b><small>{size}</small>{actions}</span>}
      {open && <Dialog title={file.name} onClose={() => setOpen(false)}>
        {url && <img className="tw-post-image-full" src={url} alt={file.name} />}
        {previewError ? <p role="alert">{messageErrorText(previewError, locale)} <button type="button" onClick={() => setAttempt(n => n + 1)}>{t('common_retry')}</button></p>
          : !url && <p role="status">{t('teams_loading')}</p>}
        {error && <p role="alert">{messageErrorText(error, locale)}</p>}
        <div className="tw-post-file-controls">{tile && <small>{size}</small>}{actions}
          <button type="button" data-autofocus onClick={() => setOpen(false)}>{t('common_close')}</button>
        </div>
      </Dialog>}
      {!open && error && <small role="alert">{messageErrorText(error, locale)}</small>}
    </li>;
  }
  return <li className="tw-file" data-kind="file">
    <Icon name="file" />
    <span className="tw-file-text"><b>{file.name}</b>
      <small role={error ? 'alert' : 'status'}>{error ? messageErrorText(error, locale) : busy ? t('teams_loading') : size}</small></span>
    <span className="tw-file-actions">{actions}</span>
    {open && <Dialog title={file.name} onClose={() => setOpen(false)}>
      <pre className="tw-file-textview">{text}{file.byteLength > 256 * 1024 ? `\n${t('tw_file_truncated')}` : ''}</pre>
    </Dialog>}
  </li>;
}

const pictureCache = new WeakMap<Api, Map<string, { expires: number; blob: Blob }>>();
const pictureKey = (scope: ExecutionScope, file: MessageAttachment) =>
  JSON.stringify([scope.teamId, scope.generation, file.attachmentId, file.sha256]);

async function pictureBlob(api: Api, scope: ExecutionScope, file: MessageAttachment, signal: AbortSignal): Promise<Blob> {
  let cache = pictureCache.get(api);
  if (!cache) { cache = new Map(); pictureCache.set(api, cache); }
  const key = pictureKey(scope, file), known = cache.get(key);
  if (known && known.expires > Date.now()) {
    cache.delete(key);
    cache.set(key, known);
    return known.blob;
  }
  const blob = blobOf(file, await downloadAttachment(api, scope, file, signal));
  if (blob.size <= AUTO_PREVIEW_BYTES) {
    cache.delete(key);
    cache.set(key, { expires: Date.now() + 60_000, blob });
    while (cache.size > 8) cache.delete(cache.keys().next().value!);
  }
  return blob;
}

function MessageMedia({ api, scope, file, locale, save, onRevoke }: {
  api: Api; scope: ExecutionScope; file: MessageAttachment; locale: string;
  save(file: MessageAttachment, bytes: Uint8Array<ArrayBuffer>): void; onRevoke?(file: MessageAttachment): void;
}) {
  const t = useTeamsText(locale);
  const [saving, setSaving] = useState(false), [error, setError] = useState('');
  const pending = useRef<AbortController>();
  useEffect(() => () => pending.current?.abort(), []);
  async function download() {
    if (pending.current) return;
    const request = new AbortController();
    pending.current = request;
    setSaving(true);
    setError('');
    try {
      const bytes = await downloadAttachment(api, scope, file, request.signal);
      if (!request.signal.aborted) save(file, bytes);
    } catch (cause) {
      if (!request.signal.aborted) setError(messageErrorText(cause instanceof Error ? cause.message : 'ATTACHMENT_UNREADABLE', locale));
    } finally {
      if (!request.signal.aborted) { pending.current = undefined; setSaving(false); }
    }
  }
  return <ReceivedMedia api={api} scope={scope} file={file} locale={locale}>
    <button type="button" className="tw-icon-btn" disabled={saving} aria-label={t('tw_file_save_fmt', file.name)}
      onClick={() => void download()}><Icon name="download" /></button>
    {onRevoke && <button type="button" className="tw-icon-btn tw-danger" aria-label={t('tw_file_take_back_fmt', file.name)}
      onClick={() => onRevoke(file)}><Icon name="trash" /></button>}
    {error && <small role="alert">{error}</small>}
  </ReceivedMedia>;
}
