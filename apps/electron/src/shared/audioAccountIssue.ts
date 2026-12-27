// The public audio error DTO has a fixed set of kinds. Only pass these safe
// messages through it, never provider response text or account identifiers.
export const AUDIO_ACCOUNT_CHECK_MS = 10_000;

export const audioAccountMessages = {
  quota_exhausted: 'Cloud audio quota exhausted',
  rate_limited: 'Cloud audio is rate limited',
  needs_auth: 'Cloud audio authentication failed',
  access_denied: 'Cloud audio access denied',
  accounts_unavailable: 'No cloud audio account is available',
  service_error: 'Cloud audio service unavailable',
  request_timeout: 'Cloud audio request timed out',
  check_timeout: 'Cloud audio account check timed out',
} as const;

export type AudioAccountIssue = keyof typeof audioAccountMessages;

export function audioAccountIssue(value: unknown): AudioAccountIssue | undefined {
  if (typeof value !== 'string') return undefined;
  const message = value.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '').replace(/^(?:unavailable|timeout): /, '');
  return (Object.keys(audioAccountMessages) as AudioAccountIssue[]).find(key =>
    message === key || message === audioAccountMessages[key]);
}

// A failed response.done can arrive as a turn boundary from older runtimes.
// A normal completion and a cancelled response still follow their own paths.
export function realtimeFailureEvent(event: Record<string, unknown>): boolean {
  return event.type === 'error' || (event.type === 'turn_completed' && event.status === 'failed');
}

export function realtimeAccountIssue(event: Record<string, unknown>): AudioAccountIssue | undefined {
  return audioAccountIssue(event.reasonCode) ?? audioAccountIssue(event.kind) ?? audioAccountIssue(event.message);
}
