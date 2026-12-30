import { isResponseReaction, type ResponseReaction } from '../../../../packages/chat-ui/responseReaction';

interface Viewer {
  uid: string;
  isAnonymous?: boolean;
  getIdToken(): Promise<string>;
}

export async function submitResponseReaction(uid: string, reaction: ResponseReaction, current: () => Viewer | null) {
  const user = current();
  if (!user || user.isAnonymous || user.uid !== uid || !isResponseReaction(reaction)) return;
  const token = await user.getIdToken();
  if (!token || current() !== user) return;
  const { response_id, rating, revision } = reaction;
  await fetch('/v1/telemetry/reaction', {
    method: 'POST', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify({ response_id, rating, revision, platform: 'web' }),
    signal: AbortSignal.timeout(5000),
  });
}

/** No background collection. Only an explicit choice in the menu reaches this path. */
export async function recordResponseFeedback(uid: string, reaction: ResponseReaction) {
  if (typeof navigator === 'undefined' || navigator.doNotTrack === '1'
    || ('globalPrivacyControl' in navigator && navigator.globalPrivacyControl)) return;
  try {
    const { auth } = await import('../app/firebase');
    await submitResponseReaction(uid, reaction, () => auth.currentUser);
  } catch { /* Network and sign-in failures leave the choice local. */ }
}

const clocks = new Map<string, Intl.DateTimeFormat>();
export function responseTime(at: number | undefined, locale: string) {
  if (!at || !Number.isFinite(new Date(at).getTime())) return;
  let formatter = clocks.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' });
    clocks.set(locale, formatter);
  }
  return formatter.format(at);
}
