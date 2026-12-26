import { teamsFeatures } from './releaseFeatures.js';
import { MemberStatus, useMemberPresence } from './MemberPresence';
import { TeamDataSettings } from './TeamDataSettings';
import { dataText } from './data-text';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { BotDirectory } from './BotDirectory';
import { ChannelDirectory, TeamChannelAdmins, useInvitationPages } from './ChannelManagement';
import { ChatTopbarHeader } from './ChatTopbar';
import { teamsErrorText } from './errors';
import { useTeamsText } from './i18n';
import { hasTeamDuty, inviteLink, TEAM_DUTIES, type TeamCommand, type TeamDuty, type TeamInvite, type TeamMember, type TeamRole } from './index';
import { DutyFields, InvitationList, InviteFields } from './ManagementFields';
import { SettingsLayout, SettingsRole, type SettingsSection } from './SettingsLayout';
import { TeamMemberRemoval } from './TeamMemberRemoval';
import { TeamProfileSettings } from './TeamProfileSettings';
import { Avatar, Dialog, Icon, platformNotice, TeamMark, type RenderAvatar } from './ui';
import type { TeamsSnapshot, TeamsWorkspace } from './workspace';

export type TeamSettingsSection = 'general' | 'members' | 'invites' | 'channelAdmins' | 'channels' | 'bots' | 'providers' | 'data';

/** Owners manage everyone but themselves and other owners; admins manage plain members. */
export const canManageMember = (viewerRole: TeamRole, viewerUid: string, member: Pick<TeamMember, 'uid' | 'role'>): boolean =>
  member.uid !== viewerUid && member.role !== 'owner' && (viewerRole === 'owner' || (viewerRole === 'admin' && member.role === 'member'));

export interface TeamSettingsPageProps {
  workspace: TeamsWorkspace;
  snapshot: TeamsSnapshot;
  locale: string;
  initialSection?: TeamSettingsSection;
  embedded?: boolean;
  inDialog?: boolean;
  visible?: boolean;
  vertical?: boolean;
  sectionRequest?: number;
  renderAvatar?: RenderAvatar;
  onClose(): void;
  onOpenChat(): void;
  onOpenChannel?(id: string, channelGeneration?: number): void;
  onAddFriend?(member: TeamMember): void;
  onInviteFriends?(): void;
  status?: ReactNode;
  profileActionsOnly?: boolean;
  botsOnly?: boolean;
}

interface Confirmation { command: TeamCommand; title: string; body: string; confirm: string; danger: boolean }

export function TeamSettingsPage({ workspace, snapshot, locale, initialSection, embedded, inDialog, visible = true, vertical, sectionRequest, renderAvatar, onClose, onOpenChat, onOpenChannel, onAddFriend, onInviteFriends, status, profileActionsOnly, botsOnly }: TeamSettingsPageProps) {
  const t = useTeamsText(locale);
  const [section, setSection] = useState<TeamSettingsSection>(initialSection ?? 'general');
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [removing, setRemoving] = useState<Pick<TeamMember, 'uid' | 'generation'>>();
  const [inviteRole, setInviteRole] = useState<'member' | 'admin'>('member');
  const [editing, setEditing] = useState<{ member: TeamMember; duties: TeamDuty[] }>();
  const [error, setError] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  const page = useRef<HTMLElement>(null);
  useEffect(() => { if (!embedded) heading.current?.focus({ preventScroll: true }); }, [embedded, section]);
  useEffect(() => { if (initialSection || sectionRequest !== undefined) setSection(initialSection ?? 'general'); }, [initialSection, sectionRequest]);
  useEffect(() => { setConfirmation(undefined); setRemoving(undefined); setEditing(undefined); setError(''); }, [snapshot.authority, snapshot.team?.role]);

  const { team, detail, uid } = snapshot;
  const allowed = (duty: TeamDuty) => hasTeamDuty(team, duty) && (!detail || hasTeamDuty(detail.team, duty));
  const canManage = allowed('manageMembers');
  const canInvite = allowed('manageInvites');
  const canAssign = allowed('assignChannelDuties');
  const busy = snapshot.busy || snapshot.offline;
  const invitations = useInvitationPages(canInvite && team ? JSON.stringify([uid, team.id, team.generation, team.role, detail?.inviteRevision]) : undefined, detail ?? undefined, async afterInviteId => {
    if (!team) throw new Error('MEMBERSHIP_REQUIRED');
    const result = await workspace.api.execute({ action: 'listInvites', teamId: team.id, afterInviteId });
    return { invites: result.invites ?? [], nextInviteId: result.nextInviteId };
  });
  const sections: SettingsSection<TeamSettingsSection>[] = [
    ...(!botsOnly ? [
    { id: 'general' as const, text: t('settings_group_general'), icon: 'sliders' as const },
    { id: 'members' as const, text: t('tw_team_members_roles'), icon: 'person' as const },
    ...(onOpenChannel ? [{ id: 'channels' as const, text: t('teams_settings_channel_directory'), icon: 'panel' as const }] : []),
    ...(canInvite ? [{ id: 'invites' as const, text: t('teams_invites'), icon: 'link' as const }] : []),
    ...(canAssign ? [{ id: 'channelAdmins' as const, text: t('teams_settings_duty_assign_channel'), icon: 'lock' as const }] : []),
    ...(teamsFeatures.datasetManagement && team?.role === 'owner' && detail?.team.role === 'owner' && detail.team.id === team.id && detail.team.generation === team.generation && workspace.api.datasets ? [
      { id: 'providers' as const, text: dataText(locale)('providers_title'), icon: 'dataset' as const },
      { id: 'data' as const, text: t('tw_team_data_settings'), icon: 'sliders' as const },
    ] : []),
    ] : []),
    { id: 'bots', text: t('remote_bots'), icon: 'bot' },
  ];
  const active = sections.find(item => item.id === section) ?? sections[0]!;
  const presence = useMemberPresence(workspace, snapshot, visible && active.id === 'members');
  useEffect(() => { if (active.id !== section) setSection(active.id); }, [active.id, section]);
  if (!team) return null;
  const selectSection = (next: TeamSettingsSection) => {
    setSection(next);
    setError('');
    if (page.current) page.current.scrollTop = 0;
  };
  const selectedMember = removing && detail?.members.find(member => member.uid === removing.uid && member.generation === removing.generation
    && canManage && canManageMember(team.role, uid, member));
  const editedMember = editing && detail?.members.find(member => member.uid === editing.member.uid && member.generation === editing.member.generation);
  const dutyConflict = editing && (!editedMember || (editedMember.dutyRevision ?? 0) !== (editing.member.dutyRevision ?? 0));
  const role = (value: TeamRole) => ({ owner: t('teams_owner'), admin: t('teams_admin'), member: t('teams_member') })[value];
  const execute = async (command: TeamCommand) => {
    setError('');
    const ok = await workspace.execute(command);
    if (ok && command.action === 'revokeInvite') invitations.markRevoked(command.inviteId);
    else if (!ok) {
      // No code: the workspace ignored the result after an invalidation, and the refreshed page shows what was applied.
      const code = workspace.getSnapshot().error;
      if (!code) return ok;
      setError(code === 'TEAM_MEMBER_HAS_BOTS' && command.action === 'leave' ? 'TEAM_LEAVE_HAS_BOTS' : code);
      if (code === 'DUTIES_CHANGED') void workspace.refresh();
    }
    return ok;
  };
  const ask = (command: TeamCommand, title: string, body: string, confirm: string, danger = true) => setConfirmation({ command, title, body, confirm, danger });
  const leaveOrDelete = () => team.role === 'owner'
    ? ask({ action: 'delete', teamId: team.id }, t('teams_confirm_delete_title_fmt', team.name), t('teams_confirm_delete_body'), t('teams_confirm_delete_button'))
    : ask({ action: 'leave', teamId: team.id, generation: team.generation }, t('teams_confirm_leave_title_fmt', team.name), t('teams_confirm_leave_body'), t('teams_confirm_leave_button'));
  const loading = snapshot.loadError && !snapshot.detailLoading
    ? <div className="tw-form"><p role="alert" className="tw-error">{teamsErrorText(snapshot.loadError, locale)}</p>
      <button type="button" onClick={() => void workspace.refresh()}>{t('common_retry')}</button></div>
    : <p role="status">{t('teams_loading')}</p>;
  const count = t(team.memberCount === 1 ? 'teams_members_count_one_fmt' : 'teams_members_count_other_fmt', team.memberCount);
  const label = t(profileActionsOnly ? 'teams_team_details' : 'tw_team_settings');
  const back = <button type="button" className="tw-icon-btn" aria-label={t('tw_team_settings_back')} title={t('tw_team_settings_back')} onClick={onClose}>
    <Icon name="chevronLeft" />
  </button>;

  return <section ref={page} className={embedded ? 'tw-panel-settings' : 'tw-scope tw-settings-page tw-team-settings-page'} aria-label={label} onKeyDown={event => {
    if (embedded || event.key !== 'Escape' || event.defaultPrevented || confirmation || selectedMember
      || (event.target as HTMLElement).closest?.('dialog')) return;
    event.preventDefault();
    event.stopPropagation();
    onClose();
  }}>
    {!embedded ? <ChatTopbarHeader><header className="tw-conv-head">
      {back}
      <div className="tw-conv-identity">
        <TeamMark id={team.id} name={team.name} avatar={detail?.profile?.avatar} />
        <div className="tw-conv-title"><h2>{team.name}</h2></div>
      </div>
    </header></ChatTopbarHeader> : null}
    {status}
    {profileActionsOnly ? <button type="button" className="tw-link tw-danger-btn" disabled={busy} onClick={leaveOrDelete}>{t('teams_leave')}</button> :
    <SettingsLayout tabs={embedded && !inDialog} inDialog={inDialog} vertical={vertical} label={label} sections={sections} active={active} heading={heading} onSelect={selectSection}
      headingAction={active.id === 'members' && canInvite ? <button type="button" className="tw-primary tw-team-invite-member"
        aria-haspopup={onInviteFriends ? 'dialog' : undefined} disabled={!detail || busy}
        onClick={() => onInviteFriends ? onInviteFriends() : selectSection('invites')}>
        <Icon name="plus" />{t('tw_team_invite_member')}
      </button> : null}>
      {error && !confirmation ? <p role="alert" className="tw-error">{teamsErrorText(error, locale)}</p> : null}
      {teamsFeatures.datasetManagement && visible && (active.id === 'providers' || active.id === 'data') && <TeamDataSettings
        key={JSON.stringify([uid, team.id, team.generation, active.id])} api={workspace.api} team={team.id} page={active.id} locale={locale} />}
      <div className="tw-team-general" hidden={active.id !== 'general'}>
        {active.id === 'general' && !detail ? loading : null}
        <TeamProfileSettings workspace={workspace} snapshot={snapshot} team={team} locale={locale} />
        <section className="tw-team-settings-membership" aria-label={t('teams_team_details')}>
          <div className="tw-role-line"><SettingsRole elevated={canManage}>{role(team.role)}</SettingsRole><span>{count}</span></div>
          <details className="tw-panel-disclosure">
            <summary><Icon name="lock" size={15} />{t('tw_team_platform_readable')}</summary>
            <p className="tw-hint">{platformNotice(locale)}</p>
          </details>
          <button type="button" className="tw-link tw-danger-btn" disabled={busy} onClick={leaveOrDelete}>{team.role === 'owner' ? t('teams_delete') : t('teams_leave')}</button>
        </section>
      </div>
      {active.id === 'members' ? detail || inDialog ? <div className="tw-settings-group">
        {!detail ? loading : null}
        <ul className="tw-people tw-settings-fields tw-team-roster" aria-label={t('teams_members')}>
          {(detail?.members ?? snapshot.directory).map(member => {
            const identity = <>
              <Avatar identity={{ kind: 'user', id: member.uid, name: member.displayName }} size={32} render={renderAvatar} />
              <div className="tw-person-text">
                <div className="tw-team-member-name"><b>{member.displayName}</b>
                  {member.uid === uid ? <small>{t('teams_you')}</small> : null}</div>
                <div className="tw-role-line"><SettingsRole elevated={member.role !== 'member'}>{role(member.role)}</SettingsRole><MemberStatus presence={presence} uid={member.uid} locale={locale} /></div>
              </div>
            </>;
            const friend = onAddFriend && member.uid !== uid;
            const manage = !!detail && canManage && canManageMember(team.role, uid, member);
            return <li key={member.uid}>
              {friend || manage ? <details className="tw-member-actions">
                <summary className="tw-person-row" aria-label={`${member.displayName} · ${t('tw_more')}`}>
                  {identity}<span className="tw-person-more"><Icon name="more" /></span>
                </summary>
                <div className="tw-person-actions">
                  {friend ? <button type="button" aria-haspopup="dialog" onClick={() => onAddFriend(member)}>{t('friends_menu_view_profile')}</button> : null}
                  {manage && team.role === 'owner' ? <>
                    <button type="button" disabled={busy} onClick={() => { setError(''); setEditing({ member, duties: member.duties ?? [] }); }}>
                      {t('teams_settings_edit_duties')}
                    </button>
                    <button type="button" disabled={busy} onClick={() => ask(
                      { action: 'handOver', teamId: team.id, uid: member.uid, generation: member.generation,
                        expectedDutyRevision: detail.members.find(person => person.uid === uid)?.dutyRevision ?? 0,
                        requestId: crypto.randomUUID() },
                      t('tw_team_owner_title_fmt', member.displayName, team.name), t('tw_team_owner_body'), t('teams_make_owner'), false)}>
                      {t('teams_make_owner')}
                    </button>
                  </> : null}
                  {manage ? <button type="button" className="tw-danger-btn" disabled={busy}
                    onClick={() => { setError(''); setRemoving(member); }}>{t('teams_confirm_remove_button')}</button> : null}
                </div>
              </details> : <div className="tw-person-row">{identity}</div>}
            </li>;
          })}
        </ul>
      </div> : loading : null}
      {active.id === 'channels' && visible && onOpenChannel ? <ChannelDirectory workspace={workspace} snapshot={snapshot} locale={locale} showHeading={false}
        navigationRevision={sectionRequest} onOpen={onOpenChannel} /> : null}
      {active.id === 'invites' ? detail ? <div className="tw-invites">
        {onInviteFriends ? <button className="tw-invite-friends" type="button" aria-haspopup="dialog" disabled={busy} onClick={onInviteFriends}><Icon name="person" />{t('friends_invite_action')}<Icon name="chevronRight" size={14} /></button> : null}
        <h4>{t('tw_team_new_link')}</h4>
        <InviteFields locale={locale} busy={busy || invitations.busy} onCreate={options => {
          const role = team.role === 'owner' ? inviteRole : 'member';
          return workspace.submitInvite({ teamId: team.id, generation: team.generation }, { ...options, role },
            requestId => execute({ action: 'invite', teamId: team.id, requestId, role, ...options }));
        }}>
          {team.role === 'owner' ? <label>{t('tw_team_join_role')}<select name="role" value={inviteRole} disabled={busy || invitations.busy}
            onChange={event => setInviteRole(event.target.value as 'member' | 'admin')}>
            <option value="member">{t('teams_member')}</option><option value="admin">{t('teams_admin')}</option>
          </select></label> : null}
        </InviteFields>
        <h4>{t('tw_team_links')} <span>{invitations.invites.length}{invitations.nextInviteId ? '+' : ''}</span></h4>
        <InvitationList locale={locale} busy={busy || invitations.busy} links={invitations.invites} url={link => inviteLink(link.code, workspace.api.inviteProjectId)}
          subtitle={link => role((link as TeamInvite).role)}
          canRevoke={link => team.role === 'owner' || (link as TeamInvite).role === 'member'}
          onRevoke={link => ask({ action: 'revokeInvite', teamId: team.id, inviteId: link.id }, t('teams_confirm_revoke_title'),
            t('teams_confirm_revoke_body'), t('teams_revoke'))} />
        {invitations.error ? <p role="alert" className="tw-error">{teamsErrorText(invitations.error instanceof Error ? invitations.error.message : '', locale)}</p> : null}
        {invitations.nextInviteId ? <button type="button" className="tw-link" aria-busy={invitations.busy} disabled={busy || invitations.busy}
          onClick={() => void invitations.loadMore()}>{t(invitations.error ? 'common_retry' : 'tw_dsw_activity_more')}</button> : null}
      </div> : loading : null}
      {active.id === 'channelAdmins' ? <TeamChannelAdmins workspace={workspace} snapshot={snapshot} locale={locale} renderAvatar={renderAvatar} visible={visible} /> : null}
      {visible && active.id === 'bots' ? <div className="tw-embed">
        <BotDirectory key={snapshot.authority} api={workspace.api} uid={uid} team={team} members={snapshot.directory} bots={snapshot.bots} locale={locale}
          busy={snapshot.messageBusy} renderAvatar={renderAvatar} inTeamSettings actionError={snapshot.actionError}
          status={snapshot.botsUnverified ? t('teams_bots_unverified') : !snapshot.botsLoaded ? t('teams_bots_loading') : ''}
          attempt={workspace.attempt} onChanged={workspace.refreshBots}
          onOpen={async bot => { const id = await workspace.selectBotDm(bot); if (id && workspace.getSnapshot().selectedConversationId === id) onOpenChat(); }}
          onExample={async (bot, example) => { if (await workspace.openBotExample(bot, example)) onOpenChat(); }}
          onOpenChat={id => { workspace.selectConversation(id); onOpenChat(); }} />
      </div> : null}
    </SettingsLayout>}
    {confirmation ? <Dialog role="alertdialog" title={confirmation.title} description={confirmation.body} onClose={() => setConfirmation(undefined)}>
      {error ? <p role="alert" className="tw-error">{teamsErrorText(error, locale)}</p> : null}
      <div className="tw-dialog-actions">
        <button type="button" data-autofocus onClick={() => setConfirmation(undefined)}>{t('common_cancel')}</button>
        <button type="button" className={confirmation.danger ? 'tw-danger-btn' : 'tw-primary'} disabled={busy} onClick={() => {
          void execute(confirmation.command).then(ok => { if (ok) setConfirmation(undefined); });
        }}>{confirmation.confirm}</button>
      </div>
    </Dialog> : null}
    {editing && team.role === 'owner' ? <Dialog title={editing.member.displayName} onClose={() => setEditing(undefined)}>
      {error || dutyConflict ? <p role="alert" className="tw-error">{teamsErrorText(error || 'DUTIES_CHANGED', locale)}</p> : null}
      <form className="tw-form" onSubmit={event => {
        event.preventDefault();
        if (busy || dutyConflict) return;
        void execute({ action: 'role', teamId: team.id, uid: editing.member.uid, generation: editing.member.generation,
          role: editing.duties.length ? 'admin' : 'member', duties: editing.duties, expectedDutyRevision: editing.member.dutyRevision ?? 0 }).then(ok => { if (ok) setEditing(undefined); });
      }}>
        <DutyFields locale={locale} options={TEAM_DUTIES} legend={t('teams_settings_edit_duties')} value={editing.duties}
          enabled={() => !dutyConflict && !busy} onChange={duties => setEditing({ ...editing, duties })} />
        <footer><button type="button" onClick={() => setEditing(undefined)}>{t('common_cancel')}</button>
          <button type="submit" className="tw-primary" disabled={busy || dutyConflict}>{t('common_save')}</button></footer>
      </form>
    </Dialog> : null}
    {selectedMember ? <TeamMemberRemoval key={selectedMember.uid} workspace={workspace} snapshot={snapshot} team={team} member={selectedMember} locale={locale}
      onClose={() => setRemoving(undefined)} /> : null}
  </section>;
}
