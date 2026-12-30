import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { ComposerDraftContent } from '../../shared/composerDraft';
import type { ConversationSpacesSnapshot } from '../../shared/conversationSpaces';
import { DESKTOP_BRIDGE_GLOBAL } from '../../shared/desktopBridge';
import type { ImageAttachment } from '../bridge/imageInput';
import { decodeComposerDraft, encodeComposerDraft } from './composerDraftCodec';

type Draft = ComposerDraftContent | null;
type Destination = { scope: string; id: string };
type Write = Destination & { content: Draft };
type Options = {
  index?: ConversationSpacesSnapshot['composer'];
  sessionId?: string;
  input: RefObject<HTMLDivElement | null>;
  images: { current: ImageAttachment[] };
  createFile(path: string): HTMLElement;
  restored(images: ImageAttachment[]): void;
  text: string;
  files: readonly string[];
  attachments: readonly ImageAttachment[];
};

// BetaComposer is keyed by account scope. Use editor ownership (not which space
// is visible now) for delayed writes, navigation cleanup and send acknowledgements.
export function useComposerDraftPersistence(options: Options) {
  const { index, sessionId, input, images, text, files, attachments } = options;
  const api = typeof window === 'undefined' ? undefined : window[DESKTOP_BRIDGE_GLOBAL];
  const scope = api ? index?.scope : undefined;
  const [failures, setFailures] = useState(() => new Set<string>());
  const [retryCount, retry] = useState(0);
  const [reading, setReading] = useState<string>();
  const initialized = useRef(new Set<string>());
  const signatures = useRef(new Map<string, string>());
  const submitting = useRef(new Map<string, symbol>());
  const pending = useRef<Write | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hasRecord = !!sessionId && index?.entries.some(entry => entry.sessionId === sessionId);

  function report(id: string, failed: boolean) {
    setFailures(previous => {
      if (failed === previous.has(id)) return previous;
      const next = new Set(previous);
      if (failed) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function write({ scope, id, content }: Write) {
    void api!.saveComposerDraft(scope, id, content).then(() => report(id, false), () => {
      // A failed delete also needs to be retried when the editor is blank.
      signatures.current.set(id, 'failed');
      report(id, true);
    });
  }

  function flush() {
    clearTimeout(timer.current);
    if (pending.current) write(pending.current);
    pending.current = null;
  }

  function capture(id: string, editor: HTMLElement, attachments: ImageAttachment[], immediate = false) {
    if (!scope || !initialized.current.has(id)) return;
    const content = encodeComposerDraft(editor, attachments);
    if (submitting.current.has(id)) {
      if (!content) return;
      // Retyping the exact same prompt is a new edit in both processes.
      submitting.current.delete(id);
      signatures.current.delete(id);
      immediate = true;
    }
    // Images are immutable. Don't stringify multi-megabyte payloads on every keystroke.
    const signature = content ? JSON.stringify([content.parts, attachments.map(image => image.id)]) : '';
    if (signature === (signatures.current.get(id) ?? '')) return;
    signatures.current.set(id, signature);
    if (pending.current && pending.current.id !== id) flush();
    pending.current = { scope, id, content };
    clearTimeout(timer.current);
    if (immediate || !content) flush();
    else timer.current = setTimeout(flush, attachments.length ? 700 : 200);
  }

  useLayoutEffect(() => {
    if (!scope || !sessionId) return;
    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', flush);
    window.addEventListener('blur', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('beforeunload', flush);
      window.removeEventListener('blur', flush);
      flush();
    };
  }, [scope, sessionId]);

  useLayoutEffect(() => {
    if (!scope || !sessionId || initialized.current.has(sessionId)) {
      setReading(undefined);
      return;
    }
    if (!hasRecord) {
      setReading(undefined);
      initialized.current.add(sessionId);
      return;
    }
    let current = true;
    setReading(sessionId);
    void api!.readComposerDraft(scope, sessionId).then(content => {
      const editor = input.current;
      if (!current || !editor) return;
      if (content) {
        const restored = decodeComposerDraft(content, options.createFile);
        const holder = document.createElement('div');
        holder.innerHTML = restored.html;
        const early = encodeComposerDraft(editor, images.current);
        // Preserve typing during startup or a delayed IPC read. Rebuild only the
        // saved fragment, leaving the user's live selection and nodes intact.
        if (early?.parts.length && content.parts.length) holder.append(document.createTextNode('\n'));
        editor.prepend(...holder.childNodes);
        const merged = [...restored.images, ...images.current];
        images.current = merged;
        options.restored(merged);
        signatures.current.set(sessionId, JSON.stringify([content.parts, restored.images.map(image => image.id)]));
      }
      initialized.current.add(sessionId);
      report(sessionId, false);
      capture(sessionId, editor, images.current, true);
    }).catch(() => {
      // Never turn an unreadable record into a successful blank write.
      if (current) report(sessionId, true);
    }).finally(() => { if (current) setReading(undefined); });
    return () => { current = false; };
  }, [scope, sessionId, hasRecord, retryCount]);

  useLayoutEffect(() => {
    if (sessionId && input.current) capture(sessionId, input.current, images.current);
  }, [sessionId, scope, text, files, attachments, retryCount]);

  function beginSubmit() {
    if (!scope || !sessionId || !initialized.current.has(sessionId)) return;
    if (input.current) capture(sessionId, input.current, images.current);
    flush();
    const token = Symbol();
    submitting.current.set(sessionId, token);
    return (accepted: boolean) => {
      if (submitting.current.get(sessionId) !== token) return;
      submitting.current.delete(sessionId);
      if (accepted) {
        signatures.current.set(sessionId, '');
        write({ scope, id: sessionId, content: null });
      }
    };
  }

  function saveDetached(id: string, html: string, attachments: ImageAttachment[]) {
    if (!scope || !initialized.current.has(id)) return;
    const editor = document.createElement('div');
    editor.innerHTML = html;
    capture(id, editor, attachments, true);
  }
  return { beginSubmit, saveDetached, error: !!sessionId && failures.has(sessionId),
    retry: () => retry(count => count + 1), reading: !!sessionId && sessionId === reading,
    submitScope: sessionId && initialized.current.has(sessionId) ? scope : undefined };
}
