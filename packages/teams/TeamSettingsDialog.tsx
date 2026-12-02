import { useId, useState, type ReactNode } from 'react';
import { autoReplyBots } from './AutoReplyDialog';
import { scopedBots } from './BotScopeDialog';
import { ChannelPanelContent } from './ChannelManagement';
import { ChannelSettings } from './ChannelSettings';
import { ConversationPeople } from './ConversationPeople';
import { PanelTabs, SettingsLayout, type SettingsSection } from './SettingsLayout';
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

export function TeamSettingsDialog({ controller, status, onInviteFriends, ...props }: SettingsProps & {
  controller: TeamsPanel;
  status?: ReactNode;
  onInviteFriends?(): void;
}) {
  const { workspace, snapshot, locale, renderAvatar } = props;
  const t = useTeamsText(locale);
  const id = useId();
  const { team, conversation } = snapshot;
  if (!team) return null;
  const { scope, target } = controller;
  const activeConversation = scope === 'conversation' ? conversation : undefined;
  const channel = conversation?.kind === 'channel';
  const switchScope = !!conversation && !channel;
  const compact = target?.scope === 'conversation' && conversation?.kind === 'dm';
  const conversationTitle = t(channel ? 'tw_channel_settings' : 'tw_conversation_settings');
  const label = activeConversation ? conversationLabel(activeConversation, snapshot.directory, snapshot.uid, { bots: snapshot.bots, locale }) : team.name;
  const icon = activeConversation ? <ConversationLead conversation={activeConversation} label={label} snapshot={snapshot} locale={locale} size={36} render={renderAvatar} />
    : <TeamMark id={team.id} name={team.name} size={36} avatar={snapshot.detail?.profile?.avatar} />;
  return <Dialog id={controller.id} className={compact ? 'tw-settings-dialog tw-settings-dialog-compact' : 'tw-settings-dialog'}
    title={activeConversation ? conversationTitle : t('tw_team_settings')}
    subtitle={activeConversation && channel ? `#${label}` : label} icon={icon} closeLabel={t('common_close')} onClose={controller.close}>
    {switchScope ? <div className="tw-scope tw-settings-dialog-toolbar">
      <PanelTabs scope id={id} className="tw-settings-dialog-scope" label={t('tw_panel_scope')} active={scope}
        items={[{ id: 'conversation', text: t('drawer_tab_chat') }, { id: 'team', text: t('tw_team') }]}
        onSelect={controller.setScope} />
    </div> : null}
    {status}
    <div className="tw-scope tw-settings-dialog-body">
      {switchScope || scope === 'team' ? <div className="tw-settings-dialog-pane" hidden={scope !== 'team'}
        {...(switchScope ? { role: 'tabpanel', id: id + '-body-team', 'aria-labelledby': id + '-team' } : {})}>
        <TeamSettingsPage {...props} embedded inDialog visible={scope === 'team'}
          initialSection={target?.scope === 'team' ? target.section : undefined}
          sectionRequest={target?.scope === 'team' ? controller.revision : undefined}
          onClose={controller.close} onOpenChat={() => controller.finishNavigation(workspace.getSnapshot().selectedConversationId)} onInviteFriends={onInviteFriends} />
      </div> : null}
      {conversation && (switchScope || scope === 'conversation') ? <div className="tw-settings-dialog-pane" hidden={scope !== 'conversation'}
        {...(switchScope ? { role: 'tabpanel', id: id + '-body-conversation', 'aria-labelledby': id + '-conversation' } : {})}>
        {channel ? <ChannelPanelContent key={conversation.id} {...props} conversation={conversation} inDialog visible={scope === 'conversation'} />
          : <DirectConversationSettings key={conversation.id} {...props} conversation={conversation} />}
      </div> : null}
    </div>
  </Dialog>;
}

function DirectConversationSettings({ workspace, snapshot, locale, renderAvatar, onAddFriend, conversation }: SettingsProps & { conversation: TeamConversation }) {
  const t = useTeamsText(locale);
  const [section, setSection] = useState<'members' | 'bots'>('members');
  const team = snapshot.team!;
  const people = panelParticipants(conversation, snapshot, locale);
  const roster = <ConversationPeople people={people} directory={snapshot.directory} locale={locale} renderAvatar={renderAvatar} onAddFriend={onAddFriend} />;
  if (!autoReplyBots(conversation, snapshot).bots.length && !scopedBots(conversation, snapshot).length) {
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
