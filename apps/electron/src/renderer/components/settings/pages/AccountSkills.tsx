import { useEffect, useRef, useState } from 'react';
import { DESKTOP_BRIDGE_GLOBAL } from '../../../../shared/desktopBridge';
import { type AccountSkill, type AccountSkillsRequest, type AccountSkillsState, validAccountSkill } from '../../../../shared/accountSkills';
import { currentLocale, tr } from '../../../i18n/locale';
import { Card, Row } from '../rows';
import { Toggle } from '../primitives';

const syncErrors = {
  access: () => tr('account_skills_error_access'),
  invalid: () => tr('account_skills_error_invalid'),
  offline: () => tr('account_skills_error_offline'),
  conflict: () => tr('account_skills_error_conflict'),
  storage: () => tr('account_skills_error_storage'),
  runtime: () => tr('account_skills_error_runtime'),
} satisfies Record<NonNullable<AccountSkillsState['error']>, () => string>;

interface Draft {
  owner: string;
  revision: string | null;
  existing: boolean;
  skill: AccountSkill;
}

export function useAccountSkills() {
  const api = typeof window === 'undefined' ? undefined : window[DESKTOP_BRIDGE_GLOBAL]?.accountSkills;
  const [state, setState] = useState<AccountSkillsState>();
  const [draft, setDraft] = useState<Draft>();
  const [toggle, setToggle] = useState<boolean>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<AccountSkillsState['error']>();
  const generation = useRef(0);
  const owner = useRef<string | null>();
  function accept(next: AccountSkillsState) {
    if (next.owner !== owner.current) {
      owner.current = next.owner;
      setDraft(undefined);
      setToggle(undefined);
      setError(undefined);
    }
    setState(next);
  }
  useEffect(() => {
    if (!api) return;
    const read = () => {
      const id = ++generation.current;
      void api.request({ type: 'status' }).then(next => {
        if (id === generation.current) accept(next);
      }).catch(() => { if (id === generation.current) setError('offline'); });
    };
    const stop = api.onChanged(read);
    read();
    return () => { generation.current++; stop(); };
  }, [api]);

  async function send(input: Exclude<AccountSkillsRequest, {type: 'status'}>) {
    if (!api || pending || owner.current !== input.owner) return;
    setPending(true);
    setError(undefined);
    try {
      const next = await api.request(input);
      if (owner.current !== input.owner) return;
      generation.current++;
      accept(next);
      if (input.type === 'configure' && next.enabled === input.enabled) setToggle(undefined);
      if (!next.error && (input.type === 'save' || input.type === 'remove')) setDraft(undefined);
    } catch {
      if (owner.current === input.owner) setError(input.type === 'save' || input.type === 'remove' ? 'conflict' : 'offline');
    } finally { setPending(false); }
  }

  function edit(existing?: AccountSkill) {
    if (!state?.owner) return;
    setError(undefined);
    setDraft({ owner: state.owner, revision: state.revision, existing: Boolean(existing),
      skill: existing ?? { name: '', description: '', body: '', enabled: true } });
  }
  const enabled = state?.enabled ?? false;
  return {
    state, draft, edit, setDraft, send, toggle: toggle ?? enabled, setToggle, error: error ?? state?.error,
    pending, dirty: !!draft || (toggle !== undefined && toggle !== enabled),
    reset() { setToggle(undefined); setDraft(undefined); setError(undefined); },
  };
}

export function AccountSkillsPanel({ model, signIn }: {model: ReturnType<typeof useAccountSkills>; signIn: () => void}) {
  const { state, draft, toggle, pending, error, edit, reset, send } = model;
  const owner = state?.owner;
  const busy = pending || !!state?.busy;
  const skill = draft?.skill;
  const [confirm, setConfirm] = useState<Draft>();
  const update = (patch: Partial<AccountSkill>) => {
    if (draft) model.setDraft({ ...draft, skill: { ...draft.skill, ...patch } });
    setConfirm(undefined);
  };
  const duplicate = !draft?.existing && state?.skills.some(s => s.name === skill?.name);
  const status = !state ? 'loading' : !owner ? 'signed_out' : busy ? 'loading' : error ? 'failed'
    : !state.enabled ? 'off' : state.lastChecked ? 'checked' : 'loading';
  const statusLabel = {
    loading: () => tr('account_skills_loading'),
    signed_out: () => tr('account_skills_signed_out'),
    failed: () => tr('account_skills_failed'),
    off: () => tr('account_skills_off'),
    checked: () => tr('account_skills_checked'),
  }[status];
  return <section id="skills-preferences" aria-label={tr('account_skills_title')}>
    <Card title={tr('account_skills_title')}>
      <Row title={tr('account_skills_toggle')} align="center"
        badge={<span className="skills-sync-status" role="status" id="skills-sync-status">
          {statusLabel()}{status === 'checked' && state?.lastChecked
            ? ' ' + new Date(state.lastChecked).toLocaleTimeString(currentLocale(), {hour: '2-digit', minute: '2-digit'}) : ''}
        </span>}
        desc={<div id="skills-sync-description">{tr('account_skills_explanation')}</div>}>
        <Toggle value={toggle} onChange={model.setToggle} label={tr('account_skills_toggle')}
          describedBy="skills-sync-status skills-sync-description skills-save-target" disabled={!owner || pending || !!draft} />
      </Row>
      <div className="skills-save-row">
        <span id="skills-save-target">{tr(owner ? 'account_skills_scope' : 'account_skills_login_note')}</span>
        {!owner ? <button type="button" className="extension-hub-icon-text" onClick={signIn}>{tr('settings_title_account')}</button>
          : toggle !== state.enabled ? <>
            <button type="button" disabled={pending} className="extension-hub-icon-text" onClick={reset}>{tr('common_cancel')}</button>
            <button type="button" disabled={pending} className="extension-hub-primary"
              onClick={() => void send({type:'configure', owner, enabled:toggle})}>{tr('desktop_extension_save_preference')}</button>
          </> : state.enabled && <>
            <button type="button" disabled={busy} className="extension-hub-icon-text"
              onClick={() => void send({type:'refresh', owner})}>{tr('account_skills_refresh')}</button>
            <button type="button" disabled={busy || !!draft || !state.lastChecked || state.skills.length >= 64} className="extension-hub-primary account-skill-new"
              onClick={() => edit()}>{tr('account_skills_new')}</button>
          </>}
      </div>
      {error && <p className="account-skill-error" role="alert">{syncErrors[error]()}</p>}
      {owner && state.enabled && toggle && state.lastChecked !== null && <div className="account-skill-library">
        {draft && skill ? <form className="account-skill-form" onSubmit={event => {
          event.preventDefault();
          if (!busy && !duplicate && validAccountSkill(skill)) void send({type:'save', owner, revision:draft.revision, skill});
        }}>
          <label>{tr('account_skills_name')}<input autoFocus={!draft.existing} name="name" value={skill.name} disabled={draft.existing || busy}
            maxLength={64} placeholder="weekly-report" onChange={event => update({name:event.target.value})} /></label>
          <label>{tr('account_skills_description')}<input name="description" value={skill.description} disabled={busy}
            onChange={event => update({description:event.target.value})} /></label>
          <label>{tr('account_skills_body')}<textarea name="body" rows={6} value={skill.body} disabled={busy}
            onChange={event => update({body:event.target.value})} /></label>
          <label className="account-skill-check"><input type="checkbox" checked={skill.enabled} disabled={busy}
            onChange={event => update({enabled:event.target.checked})}/>{tr('account_skills_enabled')}</label>
          {duplicate && <span role="alert">{tr('account_skills_duplicate')}</span>}
          {draft.revision !== state.revision && <span role="alert">{tr('account_skills_error_conflict')}</span>}
          <div className="skills-save-row">
            {draft.existing && <button type="button" className="extension-hub-danger" disabled={busy}
              onClick={() => confirm === draft ? void send({type:'remove', owner, revision:draft.revision, name:skill.name}) : setConfirm(draft)}>
              {tr(confirm === draft ? 'account_skills_confirm_remove' : 'account_skills_remove')}</button>}
            <button type="button" className="extension-hub-icon-text" disabled={busy} onClick={reset}>{tr('common_cancel')}</button>
            <button type="submit" className="extension-hub-primary" disabled={busy || duplicate || !validAccountSkill(skill) || draft.revision !== state.revision}>
              {tr('account_skills_save')}</button>
          </div>
        </form> : state.skills.length ? state.skills.map(row =>
          <button type="button" className="account-skill-row" key={row.name} disabled={busy} onClick={() => edit(row)}>
            <span>/lingxi-skills:{row.name}</span><span>{tr(row.enabled ? 'account_skills_enabled' : 'account_skills_off')}</span>
          </button>) : <p>{tr('account_skills_empty')}</p>}
      </div>}
    </Card>
  </section>;
}
