import { useEffect, useState, type ReactElement } from 'react';
import type { Destination } from './DatasetConversation.js';
import { useTeamsText } from './i18n.js';
import type { TeamSummary, TeamsApi } from './index.js';
import { channelWriteScope, type TeamConversation } from './messages.js';
import { canChannelSend } from './channel-settings.js';

export type Target = {
  key: string; destination: Destination; generation: number; names: Map<string, string>;
  channel?: { conversation: TeamConversation; uid: string }; sharedBot?: string;
};

function sharedBotOf(entry: TeamConversation): string | undefined {
  if (entry.kind !== 'bot_dm') return;
  const bots = entry.participants.filter(id => id.startsWith('shared_bot:'));
  return bots.length === 1 ? bots[0].slice('shared_bot:'.length) : undefined;
}

export function eligibleDestination(entry: TeamConversation, uid: string, allowBot: boolean): boolean {
  const actor = 'user:' + uid;
  if (!entry.participants.includes(actor)) return false;
  if (entry.kind === 'bot_dm') return allowBot && !!sharedBotOf(entry);
  if (entry.kind !== 'channel') return entry.kind === 'dm' || entry.kind === 'group';
  const generation = entry.channelMemberGenerations?.[actor];
  return generation !== undefined && Number.isSafeInteger(generation) && generation > 0 && canChannelSend(entry, uid);
}

/** A Team and one of its conversations the person is in: where a dataset is shared or a page is published. */
export function DestinationPicker({ api, uid, teams, locale, onChange, allowBot = false }: {
  api: TeamsApi; uid: string; teams: TeamSummary[]; locale: string; allowBot?: boolean; onChange(target?: Target): void;
}): ReactElement {
  const t = useTeamsText(locale);
  const [team, setTeam] = useState('');
  const [room, setRoom] = useState('');
  const [rooms, setRooms] = useState<TeamConversation[]>([]);
  const [names, setNames] = useState<Map<string, string>>(new Map());
  const generation = teams.find(entry => entry.id === team)?.generation;

  useEffect(() => {
    setRooms([]);
    setRoom('');
    setNames(new Map());
    if (!team || generation === undefined) return;
    let current = true;
    void api.detail(team).then(detail => { if (current) setNames(new Map(detail.members.map(member => [member.uid, member.displayName]))); }, () => undefined);
    const stop = api.watchMessages({ teamId: team, generation }, '', snapshot => {
      if (!current || snapshot.uid !== uid || snapshot.teamId !== team || snapshot.generation !== generation) return;
      if (snapshot.kind === 'error') { setRooms([]); setRoom(''); }
      if (snapshot.kind === 'directory' && !snapshot.fromCache) {
        const available = snapshot.conversations.filter(entry => eligibleDestination(entry, uid, allowBot));
        setRooms(available);
        setRoom(id => available.some(entry => entry.id === id) ? id : '');
      }
    });
    return () => { current = false; stop(); };
  }, [api, team, generation, uid, allowBot]);

  const selected = rooms.find(entry => entry.id === room && eligibleDestination(entry, uid, allowBot));
  const sharedBot = selected && sharedBotOf(selected);
  const channel = selected?.kind === 'channel' ? { conversation: selected, uid } : undefined;
  const key = selected && generation !== undefined ? JSON.stringify([uid, team, generation, room, selected.kind, sharedBot,
    channel && channelWriteScope(channel.conversation, uid).channelGeneration, channel?.conversation.posting?.mode]) : undefined;
  useEffect(() => {
    onChange(key && generation !== undefined ? { key, destination: { team, conversation: room }, generation, names, channel, sharedBot } : undefined);
    // New messages in the directory must not reset an in-flight publication.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, names]);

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
