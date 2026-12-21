import { useWebAudio } from '../chat/agent/WebAudio';
import { useId, useRef, useState, type ReactNode } from 'react';
import { ComposerActionIcon, ComposerEditor, ComposerImageThumbnail, ComposerSurface, ComposerToolbar } from '../../../../packages/chat-ui/ComposerSurface';
import type { ImageRefDto } from '@lingxi/bridge-client';
import type { FileReceipt } from '@lingxi/bridge-client/remote';
import type { Locale } from '../utils/locale';
import { ImageRejected, shrinkImage } from './imageShrink';
import { MAX_IMAGE_ATTACHMENTS } from './reuse';
import { t, type StringKey } from './strings';

interface ComposerProps {
  locale: Locale;
  sessionId?: string;
  /** A turn is running: text only, and the stop button shows. */
  running: boolean;
  disabled: boolean;
  files?: readonly FileReceipt[];
  onRemoveFile?(ref: string): void;
  fileActions?: ReactNode;
  controls?: ReactNode;
  speech?(insert: (value: string) => void, room: number, audioBusy: boolean): ReactNode;
  onSend(text: string, images: ImageRefDto[]): boolean;
  onStop(): void;
}

const IMAGE_ERRORS: Record<ImageRejected['reason'], StringKey> = {
  type: 'imageTypeError',
  decode: 'imageDecodeError',
  size: 'imageSizeError',
};

interface DraftImage {
  id: number;
  image: ImageRefDto;
}

function ImageAttachment({ image, locale, onRemove }: { image: ImageRefDto; locale: Locale; onRemove(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const src = `data:${image.media_type};base64,${image.base64}`;
  const previewLabel = t(locale, 'previewImage');
  return (
    <li className="composer-image-attachment">
      <button type="button" className="composer-image-preview" aria-label={previewLabel} aria-haspopup="dialog"
        onClick={() => {
          dialog.current?.showModal();
          setOpen(true);
        }}>
        <ComposerImageThumbnail src={src} />
      </button>
      <button type="button" className="composer-image-remove" aria-label={t(locale, 'removeImage')} onClick={onRemove}>
        <span aria-hidden="true">×</span>
      </button>
      <dialog ref={dialog} className="rc-image-preview" aria-label={previewLabel} onClose={() => setOpen(false)}>
        <button type="button" className="rc-image-preview-close" aria-label={t(locale, 'closeImagePreview')}
          onClick={() => dialog.current?.close()}>
          <span aria-hidden="true">×</span>
        </button>
        {open && <img src={src} alt={t(locale, 'imageAlt')} />}
      </dialog>
    </li>
  );
}

export function Composer({ locale, sessionId, running, disabled, files, onRemoveFile, fileActions, controls, speech, onSend, onStop }: ComposerProps) {
  const [text, setText] = useState('');
  // Remote sessions do not expose provider credentials or a browser audio binding.
  const voice = useWebAudio({ locale, scope: sessionId ?? 'remote', disabled,
    insert: value => setText(previous => previous ? previous + ' ' + value : value) });
  const [images, setImages] = useState<DraftImage[]>([]);
  const nextImageId = useRef(0);
  const [problem, setProblem] = useState<string | null>(null);
  const [shrinking, setShrinking] = useState(false);
  const preparingImages = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const attachmentButton = useRef<HTMLButtonElement>(null);
  const attachmentMenu = useRef<HTMLDivElement>(null);
  const attachmentMenuId = useId();
  const [inlineMenuOpen, setInlineMenuOpen] = useState(false);
  const nativePopover = typeof HTMLElement !== 'undefined' && 'showPopover' in HTMLElement.prototype;
  const attachmentLabel = t(locale, 'addAttachment');
  const hasFiles = Boolean(files?.length);
  const canSend = !disabled && !shrinking && (text.trim().length > 0 || (!running && (hasFiles || images.length > 0)));

  const send = (): void => {
    if (!canSend) return;
    if (!onSend(text, running ? [] : images.map(({ image }) => image))) return;
    setText('');
    // A text follow-up cannot carry images. Keep the unsent draft until idle.
    if (!running) setImages([]);
    setProblem(null);
  };

  const pick = async (selection: readonly File[]): Promise<void> => {
    if (selection.length === 0 || disabled || running || preparingImages.current) return;
    preparingImages.current = true;
    setProblem(null);
    setShrinking(true);
    try {
      const added: DraftImage[] = [];
      for (const file of selection) {
        if (images.length + added.length >= MAX_IMAGE_ATTACHMENTS) {
          setProblem(t(locale, 'imageLimit', { count: MAX_IMAGE_ATTACHMENTS }));
          break;
        }
        try {
          const image = await shrinkImage(file);
          added.push({ id: nextImageId.current++, image });
        } catch (error) {
          setProblem(t(locale, error instanceof ImageRejected ? IMAGE_ERRORS[error.reason] : 'imageDecodeError'));
        }
      }
      if (added.length > 0) setImages((current) => [...current, ...added]);
    } finally {
      preparingImages.current = false;
      setShrinking(false);
    }
  };

  return (
    <form
      className="rc-composer"
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
    >
      <ComposerSurface>
        {voice.notice}
        {hasFiles ? (
          <ul className="rc-file-attachments">
            {files?.map((file) => <li key={file.ref}>
              <span title={file.name}>{file.name}</span>
              <button type="button" className="rc-chat-action" aria-label={t(locale, 'removeFile')}
                onClick={() => onRemoveFile?.(file.ref)}>×</button>
            </li>)}
          </ul>
        ) : null}
        {images.length > 0 ? (
          <ul className="composer-image-attachments">
            {images.map(({ id, image }) => (
              <ImageAttachment key={id} image={image} locale={locale}
                onRemove={() => setImages((current) => current.filter((item) => item.id !== id))} />
            ))}
          </ul>
        ) : null}
        {problem ? <p className="rc-note rc-danger" role="alert">{problem}</p> : null}
        {running && (images.length > 0 || hasFiles) ? <p className="rc-note" role="status">{t(locale, 'imagesOnlyWhenIdle')}</p> : null}
        <ComposerEditor>
          <textarea
            className="composer-editor-control"
            aria-label={t(locale, 'composerPlaceholder')}
            value={text}
            rows={1}
            placeholder={t(locale, running ? 'composerPlaceholderRunning' : 'composerPlaceholder')}
            onChange={(event) => setText(event.target.value)}
            onPaste={(event) => {
              if (disabled || running || shrinking) return;
              const pastedImages = Array.from(event.clipboardData.files).filter((file) => file.type.startsWith('image/'));
              if (!pastedImages.length) return;
              if (!event.clipboardData.getData('text/plain')) event.preventDefault();
              void pick(pastedImages);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                send();
              }
            }}
          />
        </ComposerEditor>
        <ComposerToolbar>
          <button type="button" ref={attachmentButton} className="rc-chat-action rc-add-attachment"
            aria-label={attachmentLabel} title={attachmentLabel} disabled={disabled}
            {...(nativePopover ? { popovertarget: attachmentMenuId } : {
              'aria-controls': attachmentMenuId,
              'aria-expanded': inlineMenuOpen,
              onClick: () => setInlineMenuOpen(open => !open),
            })}>
            <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
              <path d="M12 5v14M5 12h14" />
            </svg>
          </button>
          <div id={attachmentMenuId} ref={attachmentMenu} className="rc-attachment-menu" role="group" aria-label={attachmentLabel}
            {...(nativePopover ? { popover: 'auto' } : { hidden: !inlineMenuOpen, 'data-inline': true })}>
            <button type="button" className="rc-attachment-option" disabled={disabled || running || shrinking || images.length >= MAX_IMAGE_ATTACHMENTS}
              onClick={() => {
                if (nativePopover) attachmentMenu.current?.hidePopover();
                else setInlineMenuOpen(false);
                attachmentButton.current?.focus();
                fileInput.current?.click();
              }}>{t(locale, 'attachImage')}</button>
            {fileActions}
            <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden onChange={(event) => {
              void pick(Array.from(event.target.files ?? []));
              event.target.value = '';
            }} />
          </div>
          {controls}
          {speech ? voice.dictation : voice.controls}
          {speech?.(value => setText(prior => prior ? prior + '\n' + value : value),
            8192 - new TextEncoder().encode(text).length - (text ? 1 : 0), voice.busy)}
          <div className="rc-composer-actions">
            {running && !canSend ? (
              <button type="button" className="rc-chat-action rc-composer-stop" aria-label={t(locale, 'stop')} title={t(locale, 'stop')} disabled={disabled} onClick={onStop}>
                <ComposerActionIcon action="stop" />
              </button>
            ) : null}
            <button type="submit" hidden={!canSend} className="rc-chat-action rc-composer-send" aria-label={t(locale, 'send')} title={t(locale, 'send')} disabled={!canSend}>
              <ComposerActionIcon action="send" />
            </button>
          </div>
        </ComposerToolbar>
      </ComposerSurface>
    </form>
  );
}
