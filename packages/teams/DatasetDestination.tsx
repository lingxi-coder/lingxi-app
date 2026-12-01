import { useEffect, useState, type ReactElement } from 'react';
import type { Destination } from './DatasetConversation.js';
import { useTeamsText } from './i18n.js';
import type { TeamSummary, TeamsApi } from './index.js';
import type { TeamConversation } from './messages.js';

export type Target = { destination: Destination; generation: number; names: Map<string, string> };

/** A Team and one of its conversations the person is in: where a dataset is shared or a page is published. */
export function DestinationPicker({ api, uid, teams, locale, onChange }: {
  api: TeamsApi; uid: string; teams: TeamSummary[]; locale: string; onChange(target?: Target): void;
}): ReactElement {
  const t = useTeamsText(locale);
  const [team, setTeam] = useState('');
  const [room, setRoom] = useState('');
  const [rooms, setRooms] = useState<TeamConversation[]>([]);
  const [names, setNames] = useState<Map<string, string>>(new Map());
  const generation = teams.find(entry => entry.id === team)?.generation;

  useEffect(() => {
    if (!team || generation === undefined) return;
    let current = true;
    void api.detail(team).then(detail => { if (current) setNames(new Map(detail.members.map(member => [member.uid, member.displayName]))); }, () => undefined);
    const stop = api.watchMessages({ teamId: team, generation }, '', snapshot => {
      if (snapshot.kind === 'directory' && !snapshot.fromCache) {
        setRooms(snapshot.conversations.filter(entry => entry.kind !== 'channel' && entry.participants.includes('user:' + uid)));
      }
    });
    return () => { current = false; stop(); };
  }, [api, team, generation, uid]);

  useEffect(() => {
    onChange(team && room && generation !== undefined ? { destination: { team, conversation: room }, generation, names } : undefined);
    // The parent only needs the picked target.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [team, room, generation, names]);

  return <div className="tw-form tw-dsw-destination">
    <label>{t('tw_dsw_team')}<select value={team} onChange={event => { setTeam(event.currentTarget.value); setRoom(''); setRooms([]); }}>
      <option value="">{t('tw_dsw_choose_team')}</option>
      {teams.map(entry => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
    </select></label>
    <label>{t('tw_dsw_conversation')}<select value={room} disabled={!team} onChange={event => setRoom(event.currentTarget.value)}>
      <option value="">{t('tw_dsw_choose_conversation')}</option>
      {rooms.map(entry => <option key={entry.id} value={entry.id}>{entry.title}</option>)}
    </select></label>
  </div>;
}
