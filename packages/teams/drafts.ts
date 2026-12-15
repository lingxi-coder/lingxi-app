import { validMessageFormats, type MessageFormat } from './message-format.js';
import { parseMentionEntities, type MentionEntity } from './mentions.js';

const structuredPrefix = 'lingxi.teamStructuredDraft.v1.';
const updated = new EventTarget();
export type TeamDraft = { text: string; entities: MentionEntity[]; formats: MessageFormat[] };
export const teamDraftKey = (uid: string, teamId: string, generation: number, conversationId: string) =>
  [uid, teamId, generation, conversationId].join(':');

export function readTeamDraft(key: string): TeamDraft {
  const storage = globalThis.localStorage;
  const current = storage?.getItem(structuredPrefix + key);
  if (current !== null && current !== undefined) {
    const value = JSON.parse(current);
    if (typeof value?.text === 'string' && value.text)
      return { text: value.text, entities: parseMentionEntities(value.text, value.entities),
        formats: validMessageFormats(value.text, value.formats) ? value.formats : [] };
  }
  return { text: '', entities: [], formats: [] };
}

export function saveTeamDraft(key: string, value: TeamDraft) {
  const storage = globalThis.localStorage;
  const recordKey = structuredPrefix + key;
  if (value.text) storage?.setItem(recordKey, JSON.stringify({ text: value.text, entities: value.entities,
    ...(value.formats.length ? { formats: value.formats } : {}) }));
  else storage?.removeItem(recordKey);
  updated.dispatchEvent(new CustomEvent<string>('change', { detail: key }));
}

export function onTeamDraft(listener: (key: string) => void): () => void {
  const local = (event: Event) => listener((event as CustomEvent<string>).detail);
  const remote = (event: StorageEvent) => {
    if (event.key === null) { listener(''); return; }
    if (event.key.startsWith(structuredPrefix)) listener(event.key.slice(structuredPrefix.length));
  };
  updated.addEventListener('change', local);
  globalThis.addEventListener?.('storage', remote);
  return () => {
    updated.removeEventListener('change', local);
    globalThis.removeEventListener?.('storage', remote);
  };
}

/** Never expose an answer to the ordinary composer or inbox draft preview. */
export interface BotAnswerDraft {
  taskId: string;
  waitId: string;
  messageId: string;
  botId: string;
  text: string;
  formats: MessageFormat[];
  refused?: boolean;
}
const answerPrefix = 'lingxi.teamAnswer.v1.';
export function readBotAnswer(key: string): BotAnswerDraft | undefined {
  try {
    const source = globalThis.localStorage?.getItem(answerPrefix + key);
    if (!source) return;
    const draft: BotAnswerDraft = JSON.parse(source);
    if (draft && [draft.taskId, draft.waitId, draft.messageId, draft.botId].every(id => typeof id === 'string' && id)
      && typeof draft.text === 'string' && Array.isArray(draft.formats) && validMessageFormats(draft.text, draft.formats)) return draft;
  } catch { /* An unreadable answer must never be reinterpreted as a message. */ }
}
export function saveBotAnswer(key: string, draft?: BotAnswerDraft) {
  if (draft) globalThis.localStorage?.setItem(answerPrefix + key, JSON.stringify(draft));
  else globalThis.localStorage?.removeItem(answerPrefix + key);
}
