import { useRef, useState, type ReactElement } from 'react';
import { teamsErrorText } from './errors.js';
import { inviteCode } from './index.js';
import { Dialog, platformNotice } from './ui';
import type { TeamsSnapshot, TeamsWorkspace } from './workspace.js';
import { useTeamsText } from './i18n.js';

interface DialogProps { workspace: TeamsWorkspace; snapshot: TeamsSnapshot; locale: string; onClose(): void }

/** Name a new team. The team opens once the command is applied. */
export function CreateTeamDialog({ workspace, snapshot, locale, onClose }: DialogProps): ReactElement {
  const t = useTeamsText(locale);
  const [name, setName] = useState(''), [tried, setTried] = useState(false);
  const attempt = useRef<{ uid: string; name: string; teamId: string }>();
  const submitting = useRef(false);
  const submit = async () => {
    const trimmed = name.trim();
    if (!trimmed || snapshot.busy || submitting.current) return;
    if (attempt.current?.uid !== snapshot.uid || attempt.current.name !== trimmed)
      attempt.current = { uid: snapshot.uid, name: trimmed, teamId: crypto.randomUUID() };
    submitting.current = true;
    setTried(true);
    try {
      if (await workspace.execute({ action: 'create', teamId: attempt.current.teamId, name: trimmed })) onClose();
    } finally { submitting.current = false; }
  };
  return <Dialog title={t('tw_sidebar_create_team')} onClose={onClose}>
    <form className="tw-form" onSubmit={event => { event.preventDefault(); void submit(); }}>
      <label>{t('teams_name')}
        <input data-autofocus maxLength={80} required value={name} onChange={event => setName(event.target.value)} placeholder={t('teams_name')} autoComplete="off" />
      </label>
      <p className="tw-hint">{platformNotice(locale)}</p>
      {tried && snapshot.error ? <p role="alert" className="tw-error">{teamsErrorText(snapshot.error, locale)}</p> : null}
      <div className="tw-dialog-actions">
        <button type="button" onClick={onClose}>{t('common_cancel')}</button>
        <button type="submit" className="tw-primary" disabled={snapshot.busy || !name.trim()}>{t('teams_create')}</button>
      </div>
    </form>
  </Dialog>;
}

/** Review an invitation, then join. Opening a link never joins by itself. */
export function JoinTeamDialog({ workspace, snapshot, locale, initialCode = '', onClose, onJoined, isCurrent }: DialogProps & { initialCode?: string; onJoined?(): void; isCurrent?(): boolean }): ReactElement {
  const t = useTeamsText(locale);
  return <Dialog title={t('teams_join')} onClose={onClose}>
    <JoinTeamFields workspace={workspace} snapshot={snapshot} locale={locale} initialCode={initialCode} onJoined={onJoined} onClose={onClose} isCurrent={isCurrent} />
  </Dialog>;
}

export function JoinTeamFields({ workspace, snapshot, locale, initialCode = '', onClose, onJoined, expectedTeamId, isCurrent }: Omit<DialogProps, 'onClose'> & {
  initialCode?: string; expectedTeamId?: string; isCurrent?(): boolean; onClose?(): void; onJoined?(): void;
}) {
  const t = useTeamsText(locale);
  const [code, setCode] = useState(initialCode), [error, setError] = useState('');
  const attempt = useRef<{ uid: string; code: string; id: string }>();
  const submitting = useRef(false);
  const parsed = inviteCode(code, workspace.api.inviteProjectId);
  const submit = async () => {
    if (!parsed || snapshot.busy || submitting.current || isCurrent?.() === false) return;
    submitting.current = true;
    setError('');
    if (attempt.current?.uid !== snapshot.uid || attempt.current.code !== parsed)
      attempt.current = { uid: snapshot.uid, code: parsed, id: crypto.randomUUID() };
    try {
      const success = await workspace.execute({ action: 'join', code: parsed, requestId: attempt.current.id,
        ...(expectedTeamId ? { expectedTeamId } : {}) });
      if (isCurrent?.() === false) return;
      if (success) { onJoined?.(); onClose?.(); }
      else setError(workspace.getSnapshot().error || 'SERVICE_UNAVAILABLE');
    } finally { submitting.current = false; }
  };
  return <form className="tw-form" onSubmit={event => { event.preventDefault(); void submit(); }}>
      <label>{t('teams_invite_input')}
        <input data-autofocus value={code} disabled={snapshot.busy} onChange={event => { setCode(event.target.value); setError(''); }} maxLength={200} autoComplete="off" spellCheck={false}
          placeholder={t('teams_invite_input')} aria-invalid={code.trim() !== '' && !parsed} />
      </label>
      {code.trim() !== '' && !parsed ? <p className="tw-hint">{t('teams_invite_invalid')}</p> : null}
      <p className="tw-hint">{t('teams_join_disclosure')}</p>
      <p className="tw-hint">{platformNotice(locale)}</p>
      {error ? <p role="alert" className="tw-error">{teamsErrorText(error, locale)}</p> : null}
      <div className="tw-dialog-actions">
        {onClose ? <button type="button" onClick={onClose}>{t('common_cancel')}</button> : null}
        <button type="submit" className="tw-primary" disabled={snapshot.busy || !parsed}>{t('teams_join_confirm')}</button>
      </div>
    </form>;
}
