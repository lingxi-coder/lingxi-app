import { useBotNames, useMemberPresence } from './MemberPresence';
import { useMemo, useState, type ReactNode } from 'react';
import { autoReplyBots } from './AutoReplyDialog';
import { scopedBots } from './BotScopeDialog';
import { ChannelPanelContent } from './ChannelManagement';
import { ChannelSettings } from './ChannelSettings';
import { ConversationPeople } from './ConversationPeople';
import { SettingsLayout, type SettingsSection } from './SettingsLayout';
import { TeamSettingsPage } from './TeamSettingsPage';
import type { TeamsPanel } from './TeamSettingsSurface';
import { useTeamsText } from './i18n';
import type { TeamMember } from './index';
import type { TeamConversation } from './messages';
import { ConversationLead, Dialog, TeamMark, type RenderAvatar } from './ui';
import { conversationLabel, panelParticipants, type TeamsSnapshot, type TeamsWorkspace } from './workspace';

interface SettingsProps {
  workspace: TeamsWorkspace;
  snapshot: TeamsSnapshot;
  locale: string;
  renderAvatar?: RenderAvatar;
  onAddFriend?(member: TeamMember): void;
}

export function TeamSettingsDialog({ controller, status, onNavigate, onInviteFriends, ...props }: SettingsProps & {
  controller: TeamsPanel;
  status?: ReactNode;
  onNavigate(conversationId: string): void;
  onInviteFriends?(): void;
}) {
  const { workspace, snapshot, locale, renderAvatar } = props;
  const t = useTeamsText(locale);
  const { team, conversation } = snapshot;
  const { target } = controller;
  if (!team || !target) return null;
  const activeConversation = target.scope === 'conversation' ? conversation : undefined;
  if (target.scope === 'conversation' && activeConversation?.id !== target.conversationId) return null;
  const channel = activeConversation?.kind === 'channel';
  const compact = activeConversation?.kind === 'dm';
  const title = t(!activeConversation ? 'tw_team_settings' : channel ? 'tw_channel_settings' : 'tw_conversation_settings');
  const label = activeConversation ? conversationLabel(activeConversation, snapshot.directory, snapshot.uid, { bots: snapshot.bots, locale }) : team.name;
  const icon = activeConversation ? <ConversationLead conversation={activeConversation} label={label} snapshot={snapshot} locale={locale} size={40} render={renderAvatar} />
    : <TeamMark id={team.id} name={team.name} size={40} avatar={snapshot.detail?.profile?.avatar} />;
  return <Dialog id={controller.id} className={compact ? 'tw-settings-dialog tw-settings-dialog-compact' : 'tw-settings-dialog'}
    title={title} subtitle={channel ? `#${label}` : label} icon={icon} closeLabel={t('common_close')} onClose={controller.close}>
    <div className="tw-scope tw-settings-dialog-body">
      <div className="tw-settings-dialog-pane" data-split={!activeConversation || channel || undefined}>
        {target.scope === 'team' ? <TeamSettingsPage key={JSON.stringify([snapshot.uid, team.id, team.generation])} {...props} embedded inDialog
          initialSection={target.section} sectionRequest={controller.revision} status={status} onInviteFriends={onInviteFriends}
          onClose={controller.close} onOpenChat={() => onNavigate(workspace.getSnapshot().selectedConversationId)}
          onOpenChannel={(id, channelGeneration) => {
            workspace.openConversation(team.id, id, { joined: true, channelGeneration });
            onNavigate(id);
          }} />
          : activeConversation && (channel
            ? <ChannelPanelContent {...props} conversation={activeConversation} inDialog />
            : <DirectConversationSettings key={activeConversation.id} {...props} conversation={activeConversation} />)}
      </div>
    </div>
  </Dialog>;
}

function DirectConversationSettings({ workspace, snapshot, locale, renderAvatar, onAddFriend, conversation }: SettingsProps & { conversation: TeamConversation }) {
  const t = useTeamsText(locale);
  const [section, setSection] = useState<'members' | 'bots'>('members');
  const team = snapshot.team!;
  const { directory, uid } = snapshot;
  const bots = useBotNames(snapshot.bots);
  const people = useMemo(() => panelParticipants(conversation, { directory, bots, uid }, locale),
    [conversation, directory, bots, uid, locale]);
  const hasBots = autoReplyBots(conversation, snapshot).bots.length > 0 || scopedBots(conversation, snapshot).length > 0;
  const presence = useMemberPresence(workspace, snapshot, !hasBots || section === 'members', people);
  const roster = <ConversationPeople presence={presence} people={people} directory={snapshot.directory} locale={locale} renderAvatar={renderAvatar} onAddFriend={onAddFriend} />;
  if (!hasBots) {
    return <section className="tw-settings-section tw-settings-dialog-members">
      <div className="tw-settings-heading"><h2>{t('teams_members')}</h2></div>
      {roster}
    </section>;
  }
  const sections: SettingsSection<typeof section>[] = [
    { id: 'members', text: t('teams_members'), icon: 'person' },
    { id: 'bots', text: t('remote_bots'), icon: 'bot' },
  ];
  const active = sections.find(item => item.id === section) ?? sections[0]!;
  return <section className="tw-panel-settings">
    <SettingsLayout<'members' | 'bots'> inDialog label={t('tw_conversation_settings')} sections={sections} active={active} onSelect={setSection}>
      {active.id === 'members' ? roster
        : <ChannelSettings workspace={workspace} snapshot={snapshot} locale={locale} conversation={conversation} scope={{ teamId: team.id, generation: team.generation }} />}
    </SettingsLayout>
  </section>;
}
