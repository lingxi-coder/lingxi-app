import { memo, useMemo } from 'react';
import { MemberStatus, type Presence } from './MemberPresence';
import type { TeamMember, TeamRole } from './index';
import { useTeamsText } from './i18n';
import { Avatar, Icon, type RenderAvatar } from './ui';
import type { panelParticipants } from './workspace';

export const MemberAvatar = memo(Avatar, (a, b) => a.render === b.render && a.size === b.size && a.photo === b.photo
  && a.identity.kind === b.identity.kind && a.identity.id === b.identity.id && a.identity.name === b.identity.name);

/** Use real channel membership and roles. Connection state is not a presence signal. */
export function ChannelRoster({ presence, people, members, admins, selfRole, locale, renderAvatar, onAddFriend }: {
  presence?: Presence;
  people: ReturnType<typeof panelParticipants>;
  members: ReadonlyMap<string, TeamMember>;
  admins: ReadonlySet<string>;
  selfRole?: TeamRole;
  locale: string;
  renderAvatar?: RenderAvatar;
  onAddFriend?(member: TeamMember): void;
}) {
  const t = useTeamsText(locale);
  const section = (label: string): { label: string; rows: typeof people } => ({ label, rows: [] });
  const groups = {
    owner: section(t('tw_role_team_owner')), admin: section(t('tw_role_team_admin')),
    channel: section(t('tw_role_channel_admin')), members: section(t('teams_members')), bots: section(t('remote_bots')),
  };
  for (const person of people) {
    const role = person.self ? selfRole : members.get(person.id)?.role;
    const group = person.kind === 'bot' ? 'bots' : role === 'owner' || role === 'admin' ? role
      : admins.has(person.id) ? 'channel' : 'members';
    groups[group].rows.push(person);
  }
  return <div className="tw-channel-members">
    {Object.entries(groups).map(([group, { label, rows }]) => !rows.length ? null : <section key={group}>
      <div className="tw-channel-group"><h3>{label}</h3><span>{rows.length}</span></div>
      <ul className="tw-people" data-channel-group={group} aria-label={label}>
        {rows.map(person => {
          const member = person.kind === 'user' && !person.self ? members.get(person.id) : undefined;
          const identity = <>
            <MemberAvatar identity={person} size={32} render={renderAvatar} />
            <div className="tw-person-text"><b title={person.name}>{person.name}</b>{person.kind !== 'task' ? <MemberStatus bot={person.kind === 'bot'} presence={presence} uid={person.id} locale={locale} /> : null}</div>
            {person.self && person.name !== t('teams_you') ? <small>{t('teams_you')}</small> : null}
          </>;
          return <li key={person.kind + ':' + person.id}>{member && onAddFriend ?
            <button type="button" className="tw-person-row" aria-haspopup="dialog"
              aria-label={`${person.name} · ${t('friends_menu_view_profile')}`} onClick={() => onAddFriend(member)}>
              {identity}<Icon name="chevronRight" size={14} />
            </button> : <div className="tw-person-row">{identity}</div>}</li>;
        })}
      </ul>
    </section>)}
  </div>;
}

export function ConversationPeople({ presence, people, directory, locale, renderAvatar, onAddFriend }: {
  presence?: Presence;
  people: ReturnType<typeof panelParticipants>;
  directory: readonly TeamMember[];
  locale: string;
  renderAvatar?: RenderAvatar;
  onAddFriend?(member: TeamMember): void;
}) {
  const t = useTeamsText(locale);
  const byId = useMemo(() => new Map(directory.map(member => [member.uid, member])), [directory]);
  return <ul className="tw-people" aria-label={t('teams_members')}>
    {people.map(person => {
      const member = person.kind === 'user' && !person.self ? byId.get(person.id) : undefined;
      const identity = <>
        <MemberAvatar identity={person} size={40} render={renderAvatar} />
        <div className="tw-person-text"><b>{person.name}</b>{person.self && person.name !== t('teams_you') ? <small>{t('teams_you')}</small>
          : person.kind === 'bot' ? <small>{t('teams_bot_tag')}</small> : null}{person.kind !== 'task' ? <MemberStatus bot={person.kind === 'bot'} presence={presence} uid={person.id} locale={locale} /> : null}</div>
      </>;
      return <li key={`${person.kind}:${person.id}`}>
        {member && onAddFriend ? <details className="tw-member-actions">
          <summary className="tw-person-row" aria-label={`${person.name} · ${t('tw_more')}`}>
            {identity}<span className="tw-person-more"><Icon name="more" /></span>
          </summary>
          <div className="tw-person-actions"><button type="button" aria-haspopup="dialog" onClick={() => onAddFriend(member)}>{t('friends_menu_view_profile')}</button></div>
        </details> : <div className="tw-person-row">{identity}</div>}
      </li>;
    })}
  </ul>;
}
