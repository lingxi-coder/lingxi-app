import type { TeamMember } from './index';
import { useTeamsText } from './i18n';
import { Avatar, Icon, type RenderAvatar } from './ui';
import type { panelParticipants } from './workspace';

export function ConversationPeople({ people, directory, locale, renderAvatar, onAddFriend }: {
  people: ReturnType<typeof panelParticipants>;
  directory: readonly TeamMember[];
  locale: string;
  renderAvatar?: RenderAvatar;
  onAddFriend?(member: TeamMember): void;
}) {
  const t = useTeamsText(locale);
  return <ul className="tw-people" aria-label={t('teams_members')}>
    {people.map(person => {
      const member = person.kind === 'user' && !person.self ? directory.find(candidate => candidate.uid === person.id) : undefined;
      const identity = <>
        <Avatar identity={person} size={40} render={renderAvatar} />
        <div className="tw-person-text"><b>{person.name}</b>{person.self && person.name !== t('teams_you') ? <small>{t('teams_you')}</small>
          : person.kind === 'bot' ? <small>{t('teams_bot_tag')}</small> : null}</div>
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
