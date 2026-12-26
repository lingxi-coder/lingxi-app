import { createHash } from 'node:crypto';

export const digest = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
export const shard = key => String(parseInt(digest(key).slice(0, 2), 16) % 16);
export const makeKey = r => [r.kind, r.sourceId, r.conversationId].join(':');
export function splitKey(key) {
  const [kind, sourceId, conversationId] = key.split(':');
  return { kind, sourceId, conversationId };
}
