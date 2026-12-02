export function retryableFirestoreError(code: string): boolean;

export function listenWithRetry<T extends { metadata: { fromCache: boolean; hasPendingWrites?: boolean } }>(
  attach: (next: (value: T) => void, fail: (error: { code: string }) => void) => () => void,
  next: (value: T, recovered: boolean) => void,
  fail: (error: { code: string }) => void,
): () => void;
