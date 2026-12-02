import { validMessageFormats, type MessageFormat } from './message-format.js';
import { parseMentionEntities, type MentionEntity } from './mentions.js';

const structuredPrefix = 'lingxi.teamStructuredDraft.v1.';
const textPrefix = 'lingxi.teamDraft.';
const mentionsPrefix = 'lingxi.teamDraftMentions.';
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
  } else {
    const text = storage?.getItem(textPrefix + key);
    if (text) {
      let entities: MentionEntity[] = [];
      try {
        const legacy = JSON.parse(storage?.getItem(mentionsPrefix + key) ?? 'null');
        if (legacy?.text === text) entities = parseMentionEntities(text, legacy.entities);
      } catch { /* Legacy mention data is optional. */ }
      return { text, entities, formats: [] };
    }
  }
  return { text: '', entities: [], formats: [] };
}

export function saveTeamDraft(key: string, value: TeamDraft) {
  const storage = globalThis.localStorage;
  const recordKey = structuredPrefix + key;
  if (value.text) storage?.setItem(recordKey, JSON.stringify({ text: value.text, entities: value.entities,
    ...(value.formats.length ? { formats: value.formats } : {}) }));
  else {
    // Clear legacy keys before removing the record that takes precedence over them.
    storage?.removeItem(textPrefix + key);
    storage?.removeItem(mentionsPrefix + key);
    storage?.removeItem(recordKey);
  }
  updated.dispatchEvent(new CustomEvent<string>('change', { detail: key }));
}

export function onTeamDraft(listener: (key: string) => void): () => void {
  const local = (event: Event) => listener((event as CustomEvent<string>).detail);
  const remote = (event: StorageEvent) => {
    if (event.key === null) { listener(''); return; }
    for (const prefix of [structuredPrefix, textPrefix]) {
      if (event.key.startsWith(prefix)) { listener(event.key.slice(prefix.length)); break; }
    }
  };
  updated.addEventListener('change', local);
  globalThis.addEventListener?.('storage', remote);
  return () => {
    updated.removeEventListener('change', local);
    globalThis.removeEventListener?.('storage', remote);
  };
}
