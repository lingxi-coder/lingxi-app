/** A local, random correlation ID. Never send the transcript key or message text. */
export interface ResponseReaction {
  response_id: string;
  revision: number;
  rating: 'good' | 'bad' | 'none';
}

export function isResponseReaction(value: unknown): value is ResponseReaction {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { response_id, revision, rating } = value as Partial<ResponseReaction>;
  const keys = Object.keys(value);
  return keys.length === 3 && keys.every(key =>
    key === 'response_id' || key === 'revision' || key === 'rating')
    && typeof response_id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(response_id)
    && typeof revision === 'number' && Number.isInteger(revision) && revision > 0 && revision <= 2147483647
    && (rating === 'good' || rating === 'bad' || rating === 'none');
}

// Keep choices across virtualized row remounts, only for the lifetime of this view.
export class ResponseReactions {
  private readonly entries = new Map<string, ResponseReaction>();

  get(key: string) { return this.entries.get(key); }

  choose(key: string, choice: 'good' | 'bad'): ResponseReaction {
    const last = this.entries.get(key);
    const next: ResponseReaction = {
      response_id: last?.response_id ?? globalThis.crypto?.randomUUID?.() ?? '',
      revision: (last?.revision ?? 0) + 1,
      rating: last?.rating === choice ? 'none' : choice,
    };
    this.entries.set(key, next);
    return next;
  }
}
