import { useEffect, useState, type ReactNode } from 'react';
import { useTeamsText } from './i18n';
import type { TeamsKey } from './i18n.generated';
import type { InviteLink, InviteOptions, TeamDuty } from './index';
import type { ChannelDuty } from './channel-settings';

type Duty = TeamDuty | ChannelDuty;
const labels: Record<Duty, TeamsKey> = {
  editProfile: 'teams_settings_duty_profile', manageMembers: 'teams_settings_duty_members', manageInvites: 'teams_settings_duty_invites',
  assignChannelDuties: 'teams_settings_duty_assign_channel', manageAccess: 'teams_settings_duty_access', approveMembers: 'teams_settings_duty_approve',
  managePosting: 'teams_settings_channel_posting', manageBots: 'teams_settings_duty_bots',
};

export function DutyFields<T extends Duty>({ locale, legend, options, value, enabled, onChange }: {
  locale: string; legend: string; options: readonly T[]; value: T[]; enabled?(duty: T): boolean; onChange(next: T[]): void;
}) {
  const t = useTeamsText(locale);
  return <fieldset className="tw-channel-picks"><legend>{legend}</legend>{options.map(duty =>
    <label key={duty}><input type="checkbox" name={duty} checked={value.includes(duty)} disabled={enabled?.(duty) === false}
      onChange={event => onChange(event.target.checked ? [...value, duty] : value.filter(item => item !== duty))} />{t(labels[duty])}</label>
  )}</fieldset>;
}

export function InviteFields({ locale, busy, children, onCreate }: {
  locale: string; busy: boolean; children?: ReactNode; onCreate(input: InviteOptions): Promise<boolean>;
}) {
  const t = useTeamsText(locale);
  const [name, setName] = useState(''), [maxUses, setMaxUses] = useState(10), [ttlSeconds, setTtl] = useState(86400);
  return <form className="tw-form tw-settings-fields" onSubmit={async event => {
    event.preventDefault();
    if (!busy && name.trim() && await onCreate({ name: name.trim(), maxUses, ttlSeconds })) setName(current => current === name ? '' : current);
  }}>
    <label>{t('teams_settings_invite_name')}<input name="name" value={name} onChange={event => setName(event.target.value)} maxLength={80} required disabled={busy} /></label>
    {children}
    <div className="tw-form-row">
      <label>{t('teams_uses')}<input type="number" name="maxUses" min={1} max={50} required value={maxUses} onChange={event => setMaxUses(Number(event.target.value))} disabled={busy} /></label>
      <label>{t('teams_expiry')}<select name="ttlSeconds" value={ttlSeconds} onChange={event => setTtl(Number(event.target.value))} disabled={busy}>
        <option value={3600}>{t('teams_hour')}</option><option value={86400}>{t('teams_day')}</option><option value={604800}>{t('teams_week')}</option>
      </select></label>
    </div>
    <footer><button type="submit" className="tw-primary" disabled={busy}>{t('teams_invite_create')}</button></footer>
  </form>;
}

export function InvitationList({ locale, links, busy, url, onRevoke, canRevoke, subtitle }: {
  locale: string; links: InviteLink[]; busy: boolean; url(link: InviteLink): string;
  onRevoke(link: InviteLink): void; canRevoke?(link: InviteLink): boolean; subtitle?(link: InviteLink): string;
}) {
  const t = useTeamsText(locale), [notice, setNotice] = useState('');
  const [, updateClock] = useState(0);
  const now = Date.now();
  const nextExpiry = links.reduce((next, link) => {
    const expiry = Date.parse(link.expiresAt);
    return !link.revoked && expiry > now ? Math.min(next, expiry) : next;
  }, Infinity);
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    const timer = setTimeout(() => updateClock(value => value + 1), Math.min(2 ** 31 - 1, Math.max(0, nextExpiry - Date.now())));
    return () => clearTimeout(timer);
  }, [nextExpiry]);
  return <>
    <ul className="tw-invite-list">{links.map(link => {
      const expired = Date.parse(link.expiresAt) <= now;
      const share = !link.revoked && !expired && link.uses < link.maxUses;
      return <li key={link.id} className="tw-managed-invite">
        <b>{link.name}</b>
        <small>{subtitle ? subtitle(link) + ' · ' : ''}{link.uses}/{link.maxUses} · {new Date(link.expiresAt).toLocaleString(locale)}</small>
        {share ? <label>{t('tw_channel_invite_link')}<input readOnly aria-label={`${t('tw_channel_invite_link')} · ${link.name}`} value={url(link)} onFocus={event => event.currentTarget.select()} /></label> : null}
        <div className="tw-channel-actions">
          {share ? <button type="button" aria-label={`${t('tw_copy')} · ${link.name}`} disabled={busy} onClick={async () => {
            if (Date.parse(link.expiresAt) <= Date.now()) { updateClock(value => value + 1); return; }
            try { await navigator.clipboard.writeText(url(link)); setNotice(t('tw_copied')); }
            catch { setNotice(t('tw_channel_invite_copy_manual')); }
          }}>{t('tw_copy')}</button> : null}
          {link.revoked ? <small>{t('teams_revoked')}</small> : expired ? <small>{t('teams_settings_invite_expired')}</small> :
            canRevoke?.(link) !== false ? <button type="button" aria-label={`${t('teams_revoke')} · ${link.name}`} disabled={busy} onClick={() => {
              if (Date.parse(link.expiresAt) <= Date.now()) { updateClock(value => value + 1); return; }
              onRevoke(link);
            }}>{t('teams_revoke')}</button> : null}
        </div>
      </li>;
    })}{!links.length ? <li className="tw-empty-line">{t('teams_invite_none')}</li> : null}</ul>
    {notice ? <p role="status">{notice}</p> : null}
  </>;
}
