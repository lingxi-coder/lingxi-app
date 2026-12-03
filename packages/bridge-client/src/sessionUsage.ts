/** The runtime issues this revision with a session usage summary. */
export interface SessionUsageRevision {
  sessionId: string;
  model: string;
  profile: string | null;
  contentRevision: string;
}

export interface SessionUsageContext {
  used: number;
  capacity: number;
  categories: { kind: string; tokens: number }[];
}

export function isSessionUsageRevision(input: unknown): input is SessionUsageRevision {
  if (!input || typeof input !== 'object') return false;
  const value = input as Partial<SessionUsageRevision>;
  return typeof value.sessionId === 'string' && typeof value.model === 'string' &&
    (value.profile === null || typeof value.profile === 'string') &&
    typeof value.contentRevision === 'string' && value.contentRevision.length > 0;
}

export function isSessionUsageContext(input: unknown): input is SessionUsageContext {
  if (!input || typeof input !== 'object') return false;
  const value = input as Partial<SessionUsageContext>;
  const count = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  return count(value.used) && count(value.capacity) && Array.isArray(value.categories) &&
    value.categories.every(row => typeof row?.kind === 'string' && count(row.tokens));
}
