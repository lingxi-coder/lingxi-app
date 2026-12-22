import { useEffect, useState } from 'react';
import { useTeamsText } from './i18n.js';
import type { TeamMessage } from './messages.js';

type Voice = NonNullable<TeamMessage['voiceReply']>;

/** No polling. Firestore advances the message, and the local deadline
 * handles a sleeping host that never published a terminal status. */
export function BotVoiceNotice({ voice, locale, retry }: { voice: Voice; locale: string; retry?: () => Promise<boolean> }) {
  const t = useTeamsText(locale);
  const [now, setNow] = useState(Date.now);
  const [busy, setBusy] = useState(false);
  const pending = voice.state === 'pending' && (voice.expiresAt ?? 0) > now;
  const deadline = pending ? voice.expiresAt : voice.retryUntil;
  useEffect(() => {
    if (!deadline || deadline <= now) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(3_600_000, Math.max(1, deadline - Date.now())));
    return () => clearTimeout(timer);
  }, [deadline, now]);
  if (voice.state === 'ready' || voice.state === 'revoked') return null;
  return <div className="tw-embed" role="status">
    <small>{pending ? t('teams_bot_voice_pending') : t('teams_bot_voice_failed')}</small>
    {!pending && retry && (voice.retryUntil ?? 0) > now && <button className="tw-link" type="button" disabled={busy} onClick={() => {
      setBusy(true);
      void retry().then(ok => { if (!ok) setBusy(false); }, () => setBusy(false));
    }}>{t('teams_bot_voice_retry')}</button>}
  </div>;
}
