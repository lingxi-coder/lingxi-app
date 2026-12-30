import { parseComposerDraft, type ComposerDraftContent } from '../../shared/composerDraft';
import { contextMentionHref, contextMentionMarkdown, parseContextMentionHref, type ContextMention } from '../../shared/contextMention';
import type { ImageAttachment } from '../bridge/imageInput';
import { tr } from '../i18n/locale';

type DraftPart = ComposerDraftContent['parts'][number];
type CreateFile = (path: string) => HTMLElement;
const ZERO_WIDTH_SPACE = '\u200b';

export function createContextMentionToken(mention: ContextMention, createFile: CreateFile): HTMLElement {
  const token = createFile(mention.target);
  const href = contextMentionHref(mention);
  delete token.dataset.fileMention;
  token.dataset.contextMention = href;
  token.setAttribute('href', href);
  const label = ({ skill: 'chat_tool_verb_skill', plugin: 'skills_source_plugin',
    file: 'desktop_navigation_file', folder: 'desktop_navigation_folder' } as const)[mention.kind];
  token.setAttribute('aria-label', tr('desktop_navigation_mention_named', tr(label), mention.name));
  const name = document.createElement('span');
  name.textContent = mention.name;
  token.replaceChildren('@', name);
  return token;
}

function appendText(parts: DraftPart[] | undefined, text: string): string {
  if (parts && text) {
    const last = parts[parts.length - 1];
    if (last?.kind === 'text') last.text += text;
    else parts.push({ kind: 'text', text });
  }
  return text;
}

// Use one traversal for submission, caret offsets and drafts. File chips are submitted
// separately, so a file-only line must not start a new paragraph in the prompt text.
function readPrompt(node: Node, parts?: DraftPart[]): string {
  if (node.nodeType === Node.TEXT_NODE) return appendText(parts, (node.nodeValue ?? '').split(ZERO_WIDTH_SPACE).join(''));
  if (node instanceof HTMLElement && node.dataset.contextMention) {
    const mention = parseContextMentionHref(node.dataset.contextMention);
    if (!mention) return appendText(parts, node.textContent ?? '');
    parts?.push({ kind: 'context', href: contextMentionHref(mention) });
    return contextMentionMarkdown(mention);
  }
  if (node instanceof HTMLElement && node.hasAttribute('data-file-mention')) {
    if (node.dataset.fileMention) parts?.push({ kind: 'file', path: node.dataset.fileMention });
    return '';
  }
  if (node instanceof HTMLBRElement) return appendText(parts, '\n');

  let text = '';
  for (const child of node.childNodes) {
    if (child instanceof HTMLElement && /^(DIV|P)$/.test(child.tagName) && text && !text.endsWith('\n')) {
      text += appendText(parts, '\n');
    }
    text += readPrompt(child, parts);
  }
  return text;
}

export function richPromptText(node: Node): string {
  return readPrompt(node);
}

export function encodeComposerDraft(editor: HTMLElement, images: readonly ImageAttachment[]): ComposerDraftContent | null {
  const parts: DraftPart[] = [];
  const text = readPrompt(editor, parts);
  if (!images.length && !text.trim() && !parts.some(part => part.kind === 'file')) return null;
  // The host validates image bytes on persistence. Typing should not decode or copy them.
  return { parts, images: images.map(({ name, media_type, base64 }) => ({ name, media_type, base64 })) };
}

export function decodeComposerDraft(content: ComposerDraftContent, createFile: CreateFile): {
  html: string; images: ImageAttachment[];
} {
  const { parts, images } = parseComposerDraft(content);
  const editor = document.createElement('div');
  for (const part of parts) {
    if (part.kind === 'text') editor.append(document.createTextNode(part.text));
    else {
      const token = part.kind === 'file'
        ? createFile(part.path)
        : createContextMentionToken(parseContextMentionHref(part.href)!, createFile);
      editor.append(token, document.createTextNode(ZERO_WIDTH_SPACE));
    }
  }
  return {
    // HTML parsing normalizes literal carriage returns, including CRLF from a paste.
    html: editor.innerHTML.replace(/\r/g, '&#13;'),
    images: images.map(image => ({
      ...image,
      id: crypto.randomUUID(),
      previewUrl: `data:${image.media_type};base64,${image.base64}`,
    })),
  };
}
