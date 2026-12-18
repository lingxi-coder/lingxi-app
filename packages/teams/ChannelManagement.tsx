import { MemberStatus, useBotNames, useMemberPresence } from './MemberPresence';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ChannelSettings as BotSettings } from './ChannelSettings';
import { ChannelRoster, MemberAvatar } from './ConversationPeople';
import { CHANNEL_DUTIES, channelCommand, channelInviteLink, DEFAULT_POSTING, type ApplicationStatus, type ChannelAccess,
  type ChannelDuty, type ChannelGrant, type ChannelInvite, type DirectoryChannel, type ChannelManagement as Management, type ChannelPatch, type ChannelPosting, type ChannelProfile, type ChannelRequest } from './channel-settings';
import { teamsText, useTeamsText } from './i18n';
import { hasTeamDuty, type InviteLink, type InvitePage, type TeamMember, type TeamRole } from './index';
import type { FriendsApi } from './friends';
import { offerErrorText } from './errors';
import type { FriendsWorkspace } from './friends-workspace';
import { DutyFields, InvitationList, InviteFields } from './ManagementFields';
import { JoinTeamFields } from './team-dialogs';
import type { NotificationMode } from '../inbox/contracts';
import type { TeamConversation } from './messages';
import { Dialog, type IconName, type RenderAvatar } from './ui';
import { SettingsLayout, SettingsRole } from './SettingsLayout';
import { useFriendsWorkspace } from './useFriendsWorkspace';
import { conversationParticipants, firstById, panelParticipants, type Identity, type TeamsSnapshot, type TeamsWorkspace } from './workspace';

type Context = { workspace: TeamsWorkspace; snapshot: TeamsSnapshot; locale: string };
type Application = { id: string; uid: string; displayName: string; inviteName: string | null };
type OwnApplication = { id: string; conversationId: string; title: string; status: ApplicationStatus; channelGeneration?: number;
  directoryAdmission?: ChannelAccess['admission']; channelApplicationRevision?: number };
type ApplicationPage<T> = { applications: T[]; nextCursor?: string; nextRefreshAt?: number };
type JoinAttempt = { generation: number; id: string; status?: ApplicationStatus };
type ChannelResponse = Partial<Omit<Management, 'channel'>> & { channel?: DirectoryChannel; channels?: DirectoryChannel[]; blockedBy?: { id: string; name: string }[];
  nextChannelId?: string; conversationId?: string; channelGeneration?: number; status?: ApplicationStatus; joined?: boolean; nextRefreshAt?: number };
const statusKey = {
  pending: 'teams_settings_application_pending', invalid: 'teams_settings_application_invalid', rejected: 'teams_settings_application_rejected', joined: 'teams_settings_application_joined',
} as const;
const applicationStatus = (status?: ApplicationStatus, admission?: ChannelAccess['admission']) =>
  status === 'pending' && admission === 'direct' ? 'invalid' : status;

function directoryAdmission(channel: DirectoryChannel, application?: OwnApplication): ChannelAccess['admission'] {
  if ((application?.channelApplicationRevision ?? -1) >= (channel.applicationRevision ?? 0) && application?.directoryAdmission) {
    return application.directoryAdmission;
  }
  return channel.admission;
}

function joinAttempt(previous: JoinAttempt | undefined, generation: number, status?: ApplicationStatus): JoinAttempt {
  const closed = status === 'invalid' || status === 'rejected';
  if (previous?.generation === generation && (!closed || status === previous.status)) return previous;
  return { generation, id: crypto.randomUUID(), status };
}

function channelError(error: unknown, locale: string) {
  const t = teamsText(locale), code = error instanceof Error ? error.message : String(error);
  if (code.includes('CHANNEL_APPLICATION_INVALID')) return t('teams_settings_application_invalid');
  if (code.includes('CHANNEL_TEAM_REQUIRED')) return t('teams_settings_channel_team_required');
  if (code.includes('CHANNEL_INVITE_INVALID')) return t('teams_settings_channel_invite_invalid');
  if (code.includes('CHANNEL_INVITE_REVOKED')) return t('teams_settings_channel_invite_revoked');
  if (code.includes('CHANNEL_INVITE_EXPIRED')) return t('teams_settings_channel_invite_expired');
  if (code.includes('CHANNEL_INVITE_EXHAUSTED')) return t('teams_settings_channel_invite_exhausted');
  if (code.includes('CHANNEL_ADMIN_REQUIRED')) return t('teams_settings_channel_admin_required');
  if (code.includes('CHANNEL_MEMBER_REQUIRED')) return t('tw_channel_member_required');
  if (code.includes('CHANNEL_MEMBER_LIMIT')) return t('teams_settings_channel_member_limit');
  if (code.includes('DUTIES_CHANGED')) return t('teams_settings_duties_changed');
  if (code.includes('STALE_CHANNEL_MEMBERSHIP')) return t('teams_settings_channel_membership_changed');
  if (code.includes('CHANNEL_ARCHIVE_REQUIRES_ORPHAN')) return t('teams_settings_channel_archive_changed');
  return t('teams_settings_channel_action_failed');
}

function makeRequest<T = ChannelResponse>(workspace: TeamsWorkspace, teamId: string, generation: number, request: ChannelRequest, signal?: AbortSignal) {
  return workspace.api.messages<T>(channelCommand({ teamId, generation }, request), signal);
}

function sameSetting(left: unknown, right: unknown): boolean {
  if (!Array.isArray(left) || !Array.isArray(right)) return left === right;
  if (left.length !== right.length) return false;
  const values = new Set(right);
  return left.every(value => values.has(value));
}

function editSetting<T, K extends keyof T>(draft: Partial<T>, key: K, value: T[K], base: T[K] | undefined): Partial<T> {
  const edited = { ...draft };
  if (sameSetting(value, base)) delete edited[key];
  else edited[key] = value;
  return edited;
}

function changedSettings<T>(draft: Partial<T>, base: T | undefined): ChannelPatch<T> | undefined {
  if (!base) return;
  const changed: Partial<T> = {};
  for (const key of Object.keys(draft) as (keyof T)[]) {
    const value = draft[key];
    if (value !== undefined && !sameSetting(value, base[key])) changed[key] = value;
  }
  if (Object.keys(changed).length) return changed as ChannelPatch<T>;
}

export function useInvitationPages<T extends InviteLink>(scope: string | undefined, first: InvitePage<T> | undefined,
  request: (afterInviteId: string, signal: AbortSignal) => Promise<InvitePage<T>>) {
  const [loaded, setLoaded] = useState<(InvitePage<T> & { scope: string })>();
  const [revoked, setRevoked] = useState<{ scope: string; ids: Set<string> }>();
  const [busy, setBusy] = useState(false), [error, setError] = useState<unknown>();
  const controller = useRef<AbortController>();
  const loading = useRef(false);
  const extra = scope && loaded?.scope === scope ? loaded : undefined;
  const nextInviteId = extra ? extra.nextInviteId : first?.nextInviteId;
  const links = new Map<string, T>();
  for (const invite of first?.invites ?? []) links.set(invite.id, invite);
  for (const invite of extra?.invites ?? []) if (!links.has(invite.id)) links.set(invite.id, invite);

  useLayoutEffect(() => {
    const current = new AbortController();
    controller.current = current;
    loading.current = false;
    setLoaded(undefined); setRevoked(undefined); setBusy(false); setError(undefined);
    return () => current.abort();
  }, [scope]);

  const loadMore = async () => {
    const operation = controller.current;
    if (!scope || !nextInviteId || !operation || operation.signal.aborted || loading.current) return;
    loading.current = true; setBusy(true); setError(undefined);
    try {
      const page = await request(nextInviteId, operation.signal);
      if (!operation.signal.aborted) {
        for (const invite of page.invites) links.set(invite.id, invite);
        setLoaded({ scope, invites: [...links.values()], nextInviteId: page.nextInviteId });
      }
    } catch (e) {
      if (!operation.signal.aborted) setError(e);
    } finally {
      if (!operation.signal.aborted) { loading.current = false; setBusy(false); }
    }
  };
  const markRevoked = (id: string) => {
    if (scope) setRevoked(current => ({ scope, ids: new Set([...(current?.scope === scope ? current.ids : []), id]) }));
  };
  return { invites: [...links.values()].map(link => revoked?.scope === scope && revoked?.ids.has(link.id) ? { ...link, revoked: true } : link),
    nextInviteId, busy, error, loadMore, markRevoked };
}

type ChannelRead<T> = { key: string; data?: T; error?: unknown };

function useChannelRead<T>(workspace: TeamsWorkspace, teamId: string, generation: number, conversationId: string, key: string | undefined) {
  const [result, setResult] = useState<ChannelRead<T>>();
  useEffect(() => {
    setResult(undefined);
    if (key === undefined) return;
    const controller = new AbortController();
    void makeRequest<T>(workspace, teamId, generation, { op: 'get', conversationId }, controller.signal).then(data => {
      if (!controller.signal.aborted) setResult({ key, data });
    }).catch(error => {
      if (!controller.signal.aborted) setResult({ key, error });
    });
    return () => controller.abort();
  }, [workspace, teamId, generation, conversationId, key]);
  return result?.key === key ? result : undefined;
}

const applicantRefreshInterval = 15_000;

function useChannelRecheck(enabled: boolean, refresh: () => void, nextRefreshAt?: number, interval = Infinity) {
  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return;
    const untilExpiry = (nextRefreshAt ?? Infinity) - Date.now();
    const delay = Math.min(interval, untilExpiry < 0 ? applicantRefreshInterval : untilExpiry);
    const refreshVisible = () => { if (document.visibilityState !== 'hidden') refresh(); };
    const timer = Number.isFinite(delay) ? setTimeout(refreshVisible, Math.min(2_147_483_647, Math.max(100, delay))) : undefined;
    window.addEventListener('focus', refreshVisible);
    document.addEventListener('visibilitychange', refreshVisible);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('focus', refreshVisible);
      document.removeEventListener('visibilitychange', refreshVisible);
    };
  }, [enabled, refresh, nextRefreshAt, interval]);
}

/** Keep one bounded page, including when the current page is revalidated in place. */
function useApplicationPages<T>(workspace: TeamsWorkspace, teamId: string, generation: number, scope: string | undefined,
  revision: string | number, conversationId?: string) {
  const [history, setHistory] = useState<{ scope: string; cursors: string[] }>();
  const cursors = history?.scope === scope ? history?.cursors ?? [] : [];
  const cursor = cursors.at(-1);
  const [refreshCount, setRefreshCount] = useState(0);
  const refresh = useCallback(() => setRefreshCount(value => value + 1), []);
  const version = JSON.stringify([revision, refreshCount]);
  const [result, setResult] = useState<{
    workspace: TeamsWorkspace; scope: string; cursor: string | undefined; version: string; data?: ApplicationPage<T>; error?: unknown;
  }>();
  const visible = scope !== undefined && result?.scope === scope && result.workspace === workspace && result.cursor === cursor ? result : undefined;
  const loading = !!scope && visible?.version !== version;
  useEffect(() => {
    if (scope === undefined) { setResult(undefined); return; }
    const controller = new AbortController();
    const identity = { workspace, scope, cursor, version };
    const page = cursor === undefined ? {} : { cursor };
    const request = conversationId ? { op: 'applications' as const, conversationId, ...page } : { op: 'myApplications' as const, ...page };
    void makeRequest<ApplicationPage<T>>(workspace, teamId, generation, request, controller.signal)
      .then(data => { if (!controller.signal.aborted) setResult({ ...identity, data }); })
      .catch(error => { if (!controller.signal.aborted) setResult({ ...identity, error }); });
    return () => controller.abort();
  }, [workspace, teamId, generation, conversationId, scope, cursor, version]);
  useChannelRecheck(!!scope && !loading, refresh, visible?.data?.nextRefreshAt, conversationId ? Infinity : applicantRefreshInterval);
  const nextCursor = visible?.data?.nextCursor;
  return { data: visible?.data, error: visible?.error, loading, refresh,
    next: scope && nextCursor ? () => setHistory({ scope, cursors: [...cursors, nextCursor] }) : undefined,
    previous: scope && cursor ? () => setHistory({ scope, cursors: cursors.slice(0, -1) }) : undefined,
  };
}

function ApplicationPageControls({ locale, page }: { locale: string; page: {
  loading: boolean; previous?: () => void; next?: () => void;
} }) {
  const t = useTeamsText(locale);
  return <div className="tw-channel-actions">
    {page.previous ? <button type="button" className="tw-link" disabled={page.loading} onClick={page.previous}>{t('remote_back')}</button> : null}
    {page.next ? <button type="button" className="tw-link" disabled={page.loading} onClick={page.next}>{t('tw_dsw_activity_more')}</button> : null}
  </div>;
}

function ChannelMemberIdentity({ identity, admin, teamRole, locale, renderAvatar }: {
  identity: Identity; admin: boolean; teamRole?: TeamRole; locale: string; renderAvatar?: RenderAvatar;
}) {
  const t = useTeamsText(locale);
  return <>
    <MemberAvatar identity={identity} size={32} render={renderAvatar} />
    <div className="tw-person-text"><b>{identity.name}</b><div className="tw-role-line">
      {identity.kind === 'bot' ? <SettingsRole>{t('teams_bot_tag')}</SettingsRole> : <>
        {teamRole === 'owner' ? <SettingsRole elevated>{t('tw_role_team_owner')}</SettingsRole> : null}
        {teamRole === 'admin' ? <SettingsRole elevated>{t('tw_role_team_admin')}</SettingsRole> : null}
        {admin ? <SettingsRole elevated>{t('tw_role_channel_admin')}</SettingsRole> : null}
        {!admin && teamRole !== 'owner' && teamRole !== 'admin' ? <SettingsRole>{t('teams_member')}</SettingsRole> : null}
      </>}
    </div></div>
  </>;
}

type DutyDraft = Pick<ChannelGrant, 'duties' | 'delegate'> & { channelGeneration: number; expectedDutyRevision: number };

function membershipGeneration(generations: Record<string, number> | undefined, uid: string) {
  const value = generations?.[`user:${uid}`];
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function activeGrant(grant: ChannelGrant | undefined) { return !!grant && (grant.delegate || grant.duties.length > 0); }

export function channelAdmins(directory: readonly TeamMember[], principalIds: ReadonlySet<string>, grants: TeamConversation['channelGrants']) {
  return new Set(directory.filter(member => {
    const principal = `user:${member.uid}`;
    const grant = grants?.[principal];
    return principalIds.has(principal) && grant?.generation === member.generation && activeGrant(grant);
  }).map(member => member.uid));
}

function ChannelDutyEditor({ management, snapshot, locale, busy, save, renderAvatar }: {
  management: Management; snapshot: TeamsSnapshot; locale: string; busy: boolean;
  save(member: TeamMember, grant: DutyDraft): Promise<boolean>; renderAvatar?: RenderAvatar;
}) {
  const t = useTeamsText(locale);
  const [editing, setEditing] = useState<{ member: TeamMember; draft: DutyDraft; originalDuties: ChannelDuty[] }>();
  const members = new Map(snapshot.directory.map(member => [member.uid, member]));
  const editingCurrent = editing && members.get(editing.member.uid)?.generation === editing.member.generation ? editing : undefined;
  const stale = editingCurrent && (!management.members.includes(editingCurrent.member.uid)
    || membershipGeneration(management.channelMemberGenerations, editingCurrent.member.uid) !== editingCurrent.draft.channelGeneration
    || (management.grants[editingCurrent.member.uid]?.revision ?? 0) !== editingCurrent.draft.expectedDutyRevision);
  return <>
    <ul className="tw-settings-fields tw-channel-roster" aria-label={t('teams_settings_edit_duties')}>
      {management.members.map(uid => {
        const member = members.get(uid);
        if (!member || member.role === 'owner' || uid === snapshot.uid && !management.assign) return null;
        const previousGrant = management.grants[uid];
        const grant = previousGrant?.generation === member.generation ? previousGrant : undefined;
        return <li key={uid}>
          <ChannelMemberIdentity identity={{ kind: 'user', id: uid, name: member.displayName }} admin={activeGrant(grant)}
            teamRole={member.role} locale={locale} renderAvatar={renderAvatar} />
          <button type="button" disabled={busy} aria-label={`${t('teams_settings_edit_duties')} · ${member.displayName}`} onClick={() => {
            setEditing({ member, originalDuties: grant?.duties ?? [], draft: { duties: grant?.duties ?? [], delegate: grant?.delegate ?? false,
              channelGeneration: membershipGeneration(management.channelMemberGenerations, uid), expectedDutyRevision: grant?.revision ?? 0 } });
          }}>{t('teams_settings_edit_duties')}</button>
        </li>;
      })}
    </ul>
    {editingCurrent ? <form className="tw-form" onSubmit={async event => {
      event.preventDefault();
      if (!busy && !stale && await save(editingCurrent.member, editingCurrent.draft)) setEditing(undefined);
    }}>
      {stale ? <p role="alert">{t('teams_settings_duties_changed')}</p> : null}
      <DutyFields locale={locale} options={CHANNEL_DUTIES} legend={editingCurrent.member.displayName} value={editingCurrent.draft.duties}
        onChange={duties => setEditing({ ...editingCurrent, draft: { ...editingCurrent.draft, duties } })}
        enabled={duty => !busy && !stale && (management.assign || (management.duties.includes(duty) && !editingCurrent.originalDuties.includes(duty)))} />
      {management.assign ? <label className="tw-channel-toggle"><input name="delegate" type="checkbox" checked={editingCurrent.draft.delegate} disabled={busy || stale}
        onChange={event => setEditing({ ...editingCurrent, draft: { ...editingCurrent.draft, delegate: event.target.checked } })} />{t('teams_settings_duty_delegate')}</label> : null}
      <footer className="tw-channel-actions">
        <button type="button" onClick={() => setEditing(undefined)}>{t('common_cancel')}</button>
        <button type="submit" className="tw-primary" disabled={busy || stale}>{t('common_save')}</button>
      </footer>
    </form> : null}
  </>;
}

function ChannelNotifications({ workspace, teamId, generation, conversationId, locale }: {
  workspace: TeamsWorkspace; teamId: string; generation: number; conversationId: string; locale: string;
}) {
  const t = useTeamsText(locale), request = workspace.api.channelNotification;
  const [mode, setMode] = useState<NotificationMode>(), [busy, setBusy] = useState(false), [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    if (request) void request({ teamId, generation }, conversationId)
      .then(value => { if (live) setMode(value); }).catch(e => { if (live) setError(channelError(e, locale)); });
    return () => { live = false; };
  }, [request, teamId, generation, conversationId, locale]);
  if (!request) return null;
  return <div className="tw-channel-field">
    <label>{t('notifications_title')} <select value={mode ?? 'mentions'} disabled={busy || !mode} onChange={async event => {
      setBusy(true); setError('');
      try { setMode(await request({ teamId, generation }, conversationId, event.target.value as NotificationMode)); }
      catch (e) { setError(channelError(e, locale)); }
      finally { setBusy(false); }
    }}>
      <option value="all">{t('inbox_notification_all')}</option><option value="mentions">{t('inbox_notification_mentions')}</option>
      <option value="none">{t('inbox_muted')}</option>
    </select></label>
    {error ? <small role="alert">{error}</small> : null}
  </div>;
}

type Section = 'general' | 'posting' | 'members' | 'access' | 'invites' | 'admins' | 'bots';

type ChannelPanelProps = Context & { conversation: TeamConversation; renderAvatar?: RenderAvatar; visible?: boolean; vertical?: boolean; inDialog?: boolean; onAddFriend?(member: TeamMember): void };

export function ChannelPanelContent(props: ChannelPanelProps) {
  const { snapshot, conversation } = props;
  const actorChannelGeneration = conversation.participants.includes(`user:${snapshot.uid}`)
    ? membershipGeneration(conversation.channelMemberGenerations, snapshot.uid) : 0;
  return <ChannelPanel key={JSON.stringify([snapshot.uid, snapshot.team?.id, snapshot.team?.generation, conversation.id, actorChannelGeneration])}
    {...props} actorChannelGeneration={actorChannelGeneration} />;
}

function ChannelPanel({ workspace, snapshot, locale, conversation, renderAvatar, visible = true, vertical, inDialog, onAddFriend, actorChannelGeneration }: ChannelPanelProps & { actorChannelGeneration: number }) {
  const t = useTeamsText(locale), team = snapshot.team!, scope = { teamId: team.id, generation: team.generation };
  const assign = hasTeamDuty(team, 'assignChannelDuties');
  const selfGrant = conversation.channelGrants?.[`user:${snapshot.uid}`];
  const principalIds = useMemo(() => new Set(conversation.participants), [conversation.participants]);
  const participant = principalIds.has(`user:${snapshot.uid}`);
  const duties = participant && team.role === 'owner' ? CHANNEL_DUTIES :
    participant && selfGrant?.generation === team.generation ? selfGrant.duties : [];
  const can = (duty: ChannelDuty) => duties.includes(duty);
  const delegating = participant && selfGrant?.generation === team.generation && selfGrant.delegate;
  const { directory, bots, uid } = snapshot;
  const membersById = useMemo(() => firstById(directory, member => member.uid), [directory]);
  const botsById = useMemo(() => firstById(bots, bot => bot.sharedBotId), [bots]);
  const names = useBotNames(bots);
  const people = useMemo(() => conversation.participants.length
    ? conversationParticipants(conversation, membersById, firstById(names, bot => bot.sharedBotId), uid, locale)
    : panelParticipants(conversation, { directory, bots: names, uid }, locale),
  [conversation, membersById, directory, names, uid, locale]);
  const canDetach = can('manageBots') || snapshot.bots.some(bot => bot.maintainer.uid === snapshot.uid &&
    bot.maintainer.generation === team.generation && principalIds.has(`shared_bot:${bot.sharedBotId}`));
  const [managing, setManaging] = useState(false);
  const [section, setSection] = useState<Section>(inDialog ? 'general' : 'members');
  const [profile, setProfile] = useState<Partial<ChannelProfile>>({});
  const [posting, setPosting] = useState<Partial<ChannelPosting>>({});
  const [access, setAccess] = useState<Partial<ChannelAccess>>({});
  const [managementRevision, refreshManagement] = useState(0);
  const [busy, setBusy] = useState(false), [actionError, setError] = useState(''), [notice, setNotice] = useState('');
  const mutationInProgress = useRef(false);
  const [confirmation, setConfirmation] = useState<{ title: string; action(): void }>();
  const [blocked, setBlocked] = useState<{ id: string; name: string }[]>([]);
  const page = useRef<HTMLElement>(null);
  const manageButton = useRef<HTMLButtonElement>(null), settingHeading = useRef<HTMLHeadingElement>(null);
  const moveFocus = useRef(false);
  const fieldsId = useId();
  const editProfile = can('editProfile');
  const hasBots = participant && people.some(person => person.kind === 'bot');
  const sections: { id: Section; text: string; icon: IconName }[] = [
    ...(inDialog || editProfile ? [{ id: 'general', text: t(inDialog ? 'settings_group_general' : 'teams_settings_duty_profile'), icon: 'sliders' } as const] : []),
    ...(inDialog || can('manageMembers') ? [{ id: 'members', text: t('teams_members'), icon: 'person' } as const] : []),
    ...(assign || delegating ? [{ id: 'admins', text: t('teams_settings_edit_duties'), icon: 'edit' } as const] : []),
    ...(can('manageAccess') || can('approveMembers') ? [{ id: 'access', text: t('teams_settings_duty_access'), icon: 'lock' } as const] : []),
    ...(can('manageInvites') ? [{ id: 'invites', text: t('teams_settings_channel_invite_links'), icon: 'link' } as const] : []),
    ...(can('managePosting') ? [{ id: 'posting', text: t('teams_settings_channel_posting'), icon: 'send' } as const] : []),
    ...(canDetach || inDialog && hasBots ? [{ id: 'bots', text: t('remote_bots'), icon: 'bot' } as const] : []),
  ];
  const active = sections.find(item => item.id === section) ?? sections[0];
  const inSettings = (inDialog || managing) && !!active;
  const presence = useMemberPresence(workspace, snapshot, visible && (!inSettings || active.id === 'members'), people, visible);
  useLayoutEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    (inSettings ? settingHeading : manageButton).current?.focus({ preventScroll: true });
  }, [inSettings]);
  const id = conversation.id, mayApprove = can('approveMembers'), mayManageAccess = can('manageAccess');
  const readSettings = visible && inSettings && (
    active.id === 'general' && editProfile || active.id === 'posting' || active.id === 'invites' || active.id === 'admins' ||
    active.id === 'access' && mayManageAccess
  );
  const readApplications = visible && inSettings && active.id === 'access' && mayApprove;
  const managementRead = useChannelRead<Management>(workspace, team.id, team.generation, id, readSettings ? JSON.stringify([
    managementRevision, conversation.title, conversation.description, conversation.visibility, conversation.admission,
    conversation.posting, conversation.inviteRevision, conversation.channelGrants, conversation.channelMemberGenerations, duties, delegating, assign,
  ]) : undefined);
  const applicationsRead = useApplicationPages<Application>(workspace, team.id, team.generation,
    readApplications ? JSON.stringify([snapshot.uid, team.id, team.generation, id, actorChannelGeneration]) : undefined,
    JSON.stringify([conversation.visibility, conversation.admission, conversation.inviteRevision, conversation.applicationRevision]), id);
  const management = managementRead?.data;
  const applications = applicationsRead.data?.applications ?? [];
  const readError = managementRead?.error ?? applicationsRead.error;
  const error = actionError || (readError ? channelError(readError, locale) : '');
  const reloadManagement = () => refreshManagement(revision => revision + 1);
  const reloadApplications = applicationsRead.refresh;
  const invitations = useInvitationPages(can('manageInvites') ? JSON.stringify([id, conversation.inviteRevision ?? 0]) : undefined, management,
    (afterInviteId, signal) => makeRequest<InvitePage>(workspace, team.id, team.generation, { op: 'listInvites', conversationId: id, afterInviteId }, signal));
  useEffect(() => { if (!visible) setConfirmation(undefined); }, [visible]);
  const run = async (request: ChannelRequest, done?: (result: ChannelResponse) => void) => {
    if (mutationInProgress.current || snapshot.offline) return false;
    mutationInProgress.current = true;
    setBusy(true); setError(''); setNotice('');
    try { const result = await makeRequest(workspace, team.id, team.generation, request); done?.(result); return true; }
    catch (e) {
      setError(channelError(e, locale));
      const code = e instanceof Error ? e.message : '';
      if (request.op === 'duties' && code.includes('DUTIES_CHANGED')) reloadManagement();
      if (request.op === 'decide' && (code.includes('CHANNEL_APPLICATION_INVALID') || code.includes('STALE_CHANNEL_MEMBERSHIP'))) reloadApplications();
      return false;
    }
    finally { mutationInProgress.current = false; setBusy(false); }
  };
  const baseline = management?.channel?.id === id ? management.channel : undefined;
  const values = { title: profile.title ?? baseline?.title ?? conversation.title,
    description: profile.description ?? baseline?.description ?? conversation.description ?? '' };
  const rule = { ...(baseline?.posting ?? conversation.posting ?? DEFAULT_POSTING), ...posting };
  const accessRule = { visibility: access.visibility ?? baseline?.visibility ?? conversation.visibility,
    admission: access.admission ?? baseline?.admission ?? conversation.admission };
  const save = (disabled: boolean) => <footer><button type="submit" className="tw-primary" disabled={disabled || busy || snapshot.offline}>{t('common_save')}</button></footer>;
  const editorDisabled = busy || snapshot.offline || !baseline;
  const selected = rule.selected.filter(principal =>
    (principal.startsWith('user:') || principal.startsWith('shared_bot:')) && principalIds.has(principal));
  const profileChanges = changedSettings<ChannelProfile>({ title: profile.title?.trim(), description: profile.description?.trim() }, baseline);
  const accessChanges = changedSettings<ChannelAccess>(access, baseline);
  const postingChanges = changedSettings({ ...posting, selected: posting.selected === undefined || rule.senders !== 'selected' ? undefined : selected }, baseline?.posting);
  const canSavePosting = !!postingChanges && (rule.senders !== 'selected' || selected.length > 0);
  const liveManagement = management && (assign || delegating) && {
    ...management, assign: management.assign && assign, delegate: management.delegate && !!delegating, duties: management.duties.filter(can),
  };
  const knownAdmins = useMemo(() => channelAdmins(directory, principalIds, conversation.channelGrants),
    [directory, principalIds, conversation.channelGrants]);
  const roster = (onlyBots = false) => <ul className="tw-settings-fields tw-channel-roster" aria-label={t(onlyBots ? 'remote_bots' : 'teams_members')}>{(onlyBots ? people.filter(person => person.kind === 'bot') : people).map(person => {
    const member = membersById.get(person.id);
    const bot = botsById.get(person.id);
    return <li key={person.kind + ':' + person.id}>
      <ChannelMemberIdentity identity={person} admin={person.kind === 'user' && knownAdmins.has(person.id)}
        teamRole={person.self ? team.role : member?.role} locale={locale} renderAvatar={renderAvatar} />
      {person.kind !== 'task' ? <MemberStatus bot={person.kind === 'bot'} presence={presence} uid={person.id} locale={locale} /> : null}
      {onAddFriend && person.kind === 'user' && !person.self && member ? <button type="button" onClick={() => onAddFriend(member)}>{t('friends_add')}</button> : null}
      {can('manageMembers') && person.kind === 'user' && !person.self && member?.role !== 'owner'
        && (team.role === 'owner' || !knownAdmins.has(person.id)) ?
        <button type="button" disabled={busy || snapshot.offline} onClick={() => setConfirmation({ title: t('tw_channel_remove_fmt', person.name),
          action: () => void run({ op: 'remove', conversationId: id, uid: person.id, actorChannelGeneration,
            channelGeneration: membershipGeneration(conversation.channelMemberGenerations, person.id) }, result => {
            setBlocked(result.blockedBy ?? []);
            if (!result.blockedBy?.length) setNotice(t('tw_channel_member_removed'));
          }) })}>{t('teams_confirm_remove_button')}</button> : null}
      {person.kind === 'bot' && (can('manageBots') || bot?.maintainer.uid === snapshot.uid) ?
        <button type="button" disabled={busy || snapshot.offline} onClick={() => setConfirmation({ title: t('tw_channel_remove_fmt', person.name),
          action: () => void run({ op: 'detachBot', conversationId: id, actorChannelGeneration, botId: person.id }, () => setNotice(t('tw_channel_bot_removed'))) })}>
          {t('teams_settings_channel_remove_bot')}
        </button> : null}
    </li>;
  })}</ul>;
  const description = conversation.description ? <p className="tw-profile-description">{conversation.description}</p> : null;
  const notifications = visible ? <ChannelNotifications workspace={workspace} teamId={team.id} generation={team.generation} conversationId={id} locale={locale} /> : null;
  const leave = participant ? <button type="button" className="tw-danger-btn" disabled={busy} onClick={() => setConfirmation({ title: t('teams_settings_leave_channel'),
    action: () => void run({ op: 'leave', conversationId: id, channelGeneration: actorChannelGeneration }, result => setBlocked(result.blockedBy ?? [])) })}>{t('teams_settings_leave_channel')}</button> : null;
  const blockedNotice = blocked.length ? <div role="alert"><p>{t('teams_settings_channel_bot_dependency')}</p>
    <ul>{blocked.map(bot => <li key={bot.id}>{bot.name}</li>)}</ul></div> : null;
  return <section ref={page} className="tw-panel-settings" aria-label={t('tw_channel_settings')}>
    {inDialog ? null : inSettings ? <button type="button" className="tw-link tw-settings-back" onClick={() => {
        moveFocus.current = true; setManaging(false); setError(''); setNotice('');
      }}>{t('tw_back_profile')}</button> :
      <div className="tw-profile-content">
        {description}
        {sections.length ? <button ref={manageButton} type="button" className="tw-primary" onClick={() => {
          moveFocus.current = true; setManaging(true);
        }}>{t('teams_settings_manage_channel')}</button> : null}
        {notifications}
        <ChannelRoster presence={presence} people={people} members={membersById} admins={knownAdmins} selfRole={team.role}
          locale={locale} renderAvatar={renderAvatar} onAddFriend={onAddFriend} />
        {hasBots && !canDetach ? <details className="tw-panel-disclosure">
          <summary>{t('remote_bots')}</summary>
          <BotSettings workspace={workspace} snapshot={snapshot} conversation={conversation} scope={scope} locale={locale} />
        </details> : null}
        {leave}
        {blockedNotice}
        {error ? <p role="alert">{error}</p> : null}
      </div>}
    {inSettings ? <SettingsLayout tabs={!inDialog} inDialog={inDialog} vertical={vertical} label={t('tw_channel_settings')} sections={sections} active={active} heading={settingHeading}
      onSelect={next => {
        setSection(next);
        setError('');
        setNotice('');
        if (page.current) page.current.scrollTop = 0;
      }}>
        {error ? <p role="alert" className="tw-error">{error}</p> : null}
        {readError ? <button type="button" className="tw-link" disabled={busy || snapshot.offline} onClick={() => {
          if (managementRead?.error) reloadManagement();
          if (applicationsRead.error) reloadApplications();
        }}>{t('common_retry')}</button> : null}
        {readSettings && !managementRead ? <p role="status">{t('teams_loading')}</p> : null}
        {notice ? <p role="status">{notice}</p> : null}
        {blockedNotice}
        {active.id === 'general' && editProfile ? <form className="tw-form" onSubmit={event => {
          event.preventDefault();
          if (profileChanges && values.title.trim()) void run({ op: 'profile', conversationId: id, actorChannelGeneration, ...profileChanges }, () => {
            setProfile({}); setNotice(t('teams_bot_scope_saved')); reloadManagement();
          });
        }}>
          <fieldset className="tw-settings-fields" disabled={editorDisabled}>
            <label>{t('teams_settings_channel_name')}<input name="title" required maxLength={120} value={values.title} onChange={event => {
              setProfile(editSetting(profile, 'title', event.target.value, baseline?.title));
            }} /></label>
            <label>{t('teams_settings_channel_description')}<textarea name="description" rows={4} maxLength={1000} value={values.description} onChange={event => {
              setProfile(editSetting(profile, 'description', event.target.value, baseline?.description));
            }} /></label>
          </fieldset>{save(!profileChanges || !values.title.trim())}
        </form> : null}
        {inDialog && active.id === 'general' ? <div className="tw-settings-group">
          {!editProfile ? <div className="tw-settings-fields">
            <label>{t('teams_settings_channel_name')}<input value={conversation.title} readOnly /></label>
            {description}
          </div> : null}
          {notifications}
          {leave}
        </div> : null}
        {active.id === 'posting' ? <form className="tw-form" onSubmit={event => {
          event.preventDefault();
          if (canSavePosting) void run({ op: 'posting', conversationId: id, actorChannelGeneration, posting: postingChanges }, () => {
            setPosting({}); setNotice(t('teams_bot_scope_saved')); reloadManagement();
          });
        }}>
          <fieldset className="tw-settings-fields" disabled={editorDisabled}>
            <div className="tw-channel-field"><label htmlFor={fieldsId + '-mode'}>{t('teams_settings_channel_mode')}</label>
              <select id={fieldsId + '-mode'} name="mode" value={rule.mode} onChange={event => {
                setPosting(editSetting(posting, 'mode', event.target.value as ChannelPosting['mode'], baseline?.posting.mode));
              }}>
              <option value="chat">{t('drawer_tab_chat')}</option><option value="posts">{t('teams_settings_channel_posts')}</option>
            </select></div>
            <div className="tw-channel-field"><label htmlFor={fieldsId + '-senders'}>{rule.mode === 'posts' ? t('tw_channel_post_permission') : t('teams_settings_channel_send_permission')}</label>
              <select id={fieldsId + '-senders'} name="senders" value={rule.senders} onChange={event => {
                setPosting(editSetting(posting, 'senders', event.target.value as ChannelPosting['senders'], baseline?.posting.senders));
              }}><option value="all">{t('teams_settings_channel_all_members')}</option><option value="selected">{t('teams_settings_channel_selected_members')}</option></select>
            </div>
            {rule.senders === 'selected' ? <fieldset className="tw-channel-picks"><legend>{t('teams_settings_channel_selected_members')}</legend>{people.map(person => {
              const principal = (person.kind === 'bot' ? 'shared_bot:' : 'user:') + person.id;
              return <label key={principal}><input name="selected" type="checkbox" value={principal} checked={selected.includes(principal)} onChange={event => {
                const next = event.target.checked ? [...selected, principal] : selected.filter(value => value !== principal);
                setPosting(editSetting(posting, 'selected', next, baseline?.posting.selected));
              }} />{person.name}{person.kind === 'bot' ? ` · ${t('teams_bot_tag')}` : ''}</label>;
            })}</fieldset> : null}
            {rule.mode === 'posts' ? <div className="tw-channel-field"><label htmlFor={fieldsId + '-replies'}>{t('teams_settings_channel_reply_permission')}</label>
              <select id={fieldsId + '-replies'} name="replies" value={rule.replies} onChange={event => {
                setPosting(editSetting(posting, 'replies', event.target.value as ChannelPosting['replies'], baseline?.posting.replies));
              }}>
                <option value="all">{t('teams_settings_channel_all_members')}</option><option value="authors">{t('teams_settings_channel_posters')}</option><option value="none">{t('teams_settings_channel_replies_closed')}</option>
              </select>
            </div> : null}
          </fieldset>{save(!canSavePosting)}
        </form> : null}
        {active.id === 'members' ? roster() : null}
        {active.id === 'access' ? <div className="tw-settings-group">
          {mayManageAccess ? <form className="tw-form" onSubmit={event => {
            event.preventDefault();
            if (accessChanges) void run({ op: 'access', conversationId: id, actorChannelGeneration, ...accessChanges }, () => {
              setAccess({}); setNotice(t('teams_bot_scope_saved')); reloadManagement(); reloadApplications();
            });
          }}>
            <fieldset className="tw-channel-picks" disabled={editorDisabled}><legend>{t('teams_settings_channel_visibility')}</legend>
              {(['directory', 'invite'] as const).map(value => <label key={value}><input type="radio" name="visibility" value={value}
                checked={accessRule.visibility === value} onChange={() => setAccess(editSetting(access, 'visibility', value, baseline?.visibility))} />
                {t(value === 'directory' ? 'teams_settings_channel_directory' : 'teams_settings_channel_invite_only')}</label>)}
            </fieldset>
            <fieldset className="tw-channel-picks" disabled={editorDisabled}><legend>{t('teams_settings_channel_admission')}</legend>
              {(['direct', 'approval'] as const).map(value => <label key={value}><input type="radio" name="admission" value={value}
                checked={accessRule.admission === value} onChange={() => setAccess(editSetting(access, 'admission', value, baseline?.admission))} />
                {t(value === 'direct' ? 'teams_settings_channel_join_direct' : 'teams_settings_channel_join_approval')}</label>)}
            </fieldset>{save(!accessChanges)}
          </form> : null}
          {mayApprove ? <div className="tw-settings-fields">
            <h3>{t('teams_settings_duty_approve')}</h3><button type="button" disabled={busy || snapshot.offline || applicationsRead.loading} onClick={reloadApplications}>{t('teams_settings_refresh')}</button>
            {applicationsRead.loading && !applicationsRead.data ? <p role="status">{t('teams_loading')}</p> : null}
            <ul className="tw-channel-roster">{applications.map(row => <li key={row.id}>
              <span>{row.displayName}{row.inviteName ? <small> · {row.inviteName}</small> : null}</span>
              <button type="button" aria-label={`${t('teams_settings_approve')} · ${row.displayName}`} disabled={busy || snapshot.offline || applicationsRead.loading} onClick={() => { void run({ op: 'decide', conversationId: id, uid: row.uid, applicationId: row.id, approve: true, actorChannelGeneration }, reloadApplications); }}>{t('teams_settings_approve')}</button>
              <button type="button" aria-label={`${t('teams_settings_reject')} · ${row.displayName}`} disabled={busy || snapshot.offline || applicationsRead.loading} onClick={() => { void run({ op: 'decide', conversationId: id, uid: row.uid, applicationId: row.id, approve: false, actorChannelGeneration }, reloadApplications); }}>{t('teams_settings_reject')}</button>
            </li>)}</ul>
            {applicationsRead.data && !applications.length && !applicationsRead.next ? <p>{t('teams_settings_no_applications')}</p> : null}
            <ApplicationPageControls locale={locale} page={applicationsRead} />
          </div> : null}
        </div> : null}
        {active.id === 'invites' ? <div className="tw-settings-group">
          <p>{t('tw_channel_invite_scope')}</p>
          <InviteFields locale={locale} busy={busy || invitations.busy || snapshot.offline}
            onCreate={options => workspace.submitInvite(scope, { ...options, conversationId: id },
              requestId => run({ op: 'createInvite', conversationId: id, actorChannelGeneration, requestId, ...options }, reloadManagement))} />
          {management ? <InvitationList locale={locale} busy={busy || invitations.busy || snapshot.offline} links={invitations.invites}
            url={link => channelInviteLink({ teamId: team.id, conversationId: id, code: link.code }, workspace.api.inviteProjectId)}
            onRevoke={link => setConfirmation({ title: t('teams_settings_channel_invite_revoke_confirm'),
              action: () => void run({ op: 'revokeInvite', conversationId: id, actorChannelGeneration, inviteId: link.id }, () => {
                invitations.markRevoked(link.id); reloadManagement();
              }) })} /> : null}
          {invitations.error ? <p role="alert" className="tw-error">{channelError(invitations.error, locale)}</p> : null}
          {management && invitations.nextInviteId ? <button type="button" className="tw-link" aria-busy={invitations.busy}
            disabled={busy || invitations.busy || snapshot.offline} onClick={() => void invitations.loadMore()}>
            {t(invitations.error ? 'common_retry' : 'tw_dsw_activity_more')}
          </button> : null}
        </div> : null}
        {active.id === 'admins' && liveManagement && (liveManagement.assign || liveManagement.delegate) ? <ChannelDutyEditor key={id} management={liveManagement} snapshot={snapshot}
          renderAvatar={renderAvatar} locale={locale} busy={busy || snapshot.offline}
          save={(member, grant) => run({ op: 'duties', conversationId: id, uid: member.uid, memberGeneration: member.generation, actorChannelGeneration, ...grant }, reloadManagement)} /> : null}
        {active.id === 'bots' ? <>{hasBots ? roster(true) : null}
          <BotSettings workspace={workspace} snapshot={snapshot} conversation={conversation} scope={scope} locale={locale} /></> : null}
    </SettingsLayout> : null}
    {confirmation ? <Dialog title={confirmation.title} onClose={() => setConfirmation(undefined)}>
      <div className="tw-dialog-actions"><button type="button" onClick={() => setConfirmation(undefined)}>{t('common_cancel')}</button>
        <button type="button" className="tw-danger-btn" onClick={() => { confirmation.action(); setConfirmation(undefined); }}>{t('teams_settings_channel_confirm')}</button></div>
    </Dialog> : null}
  </section>;
}

function useChannelPages(workspace: TeamsWorkspace, teamId: string, generation: number, op: 'list' | 'directory', enabled: boolean, revision: number) {
  const [page, setPage] = useState<{ channels: DirectoryChannel[]; nextChannelId?: string }>();
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const lifetime = useRef<AbortController>();
  const working = useRef(false);
  useLayoutEffect(() => {
    const operation = new AbortController();
    lifetime.current = operation;
    working.current = false;
    setPage(undefined); setError(undefined); setBusy(false);
    if (enabled) {
      void makeRequest(workspace, teamId, generation, { op }, operation.signal).then(result => {
        if (!operation.signal.aborted) setPage({ channels: result.channels ?? [], nextChannelId: result.nextChannelId });
      }).catch(error => { if (!operation.signal.aborted) setError(error); });
    }
    return () => operation.abort();
  }, [workspace, teamId, generation, op, enabled, revision]);
  const loadMore = async () => {
    const current = lifetime.current, afterChannelId = page?.nextChannelId;
    if (!current || current.signal.aborted || !afterChannelId || working.current) return;
    working.current = true; setBusy(true); setError(undefined);
    try {
      const result = await makeRequest(workspace, teamId, generation, { op, afterChannelId }, current.signal);
      if (!current.signal.aborted) setPage(previous => {
        const channels = new Map(previous?.channels.map(row => [row.id, row]));
        for (const row of result.channels ?? []) channels.set(row.id, row);
        return { channels: [...channels.values()], nextChannelId: result.nextChannelId };
      });
    } catch (e) { if (!current.signal.aborted) setError(e); }
    finally { if (!current.signal.aborted) { working.current = false; setBusy(false); } }
  };
  return { page, error, busy, loadMore };
}

export function TeamChannelAdmins({ workspace, snapshot, locale, renderAvatar, visible = true }: Context & { renderAvatar?: RenderAvatar; visible?: boolean }) {
  const t = useTeamsText(locale), { id: teamId, generation } = snapshot.team!;
  const canAssign = visible && hasTeamDuty(snapshot.team, 'assignChannelDuties');
  const [selected, select] = useState(''), [revision, setRevision] = useState(0), [listRevision, setListRevision] = useState(0);
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const list = useChannelPages(workspace, teamId, generation, 'list', canAssign, listRevision);
  const managementRead = useChannelRead<Management>(workspace, teamId, generation, selected, canAssign && selected ? JSON.stringify([selected, revision]) : undefined);
  const management = managementRead?.data;
  const channels = list.page?.channels;
  const actorChannelGeneration = management?.members.includes(snapshot.uid)
    ? membershipGeneration(management.channelMemberGenerations, snapshot.uid) : 0;
  if (!canAssign) return null;
  const run = async (request: ChannelRequest) => {
    setBusy(true); setError('');
    try { await makeRequest(workspace, teamId, generation, request); return true; }
    catch (e) {
      setError(channelError(e, locale));
      const code = e instanceof Error ? e.message : '';
      if (code.includes('DUTIES_CHANGED') || code.includes('STALE_CHANNEL_MEMBERSHIP') || code.includes('CHANNEL_ARCHIVE_REQUIRES_ORPHAN')) setRevision(value => value + 1);
      return false;
    }
    finally { setBusy(false); }
  };
  const readError = list.error ?? managementRead?.error;
  return <div className="tw-form">
    {error ? <p role="alert" className="tw-error">{error}</p> : null}
    {readError ? <p role="alert" className="tw-error">{channelError(readError, locale)}</p> : null}
    {channels ? <label>{t('teams_conversation_channel')}<select value={selected} disabled={busy} onChange={event => {
      select(event.target.value); setConfirmArchive(false); setError('');
    }}>
      <option value="">{t('tw_channel_choose')}</option>{channels.map(channel => <option key={channel.id} value={channel.id}>{channel.title}</option>)}
    </select></label> : !readError ? <p role="status">{t('teams_loading')}</p> : null}
    {list.page?.nextChannelId ? <button type="button" disabled={list.busy || busy} onClick={() => void list.loadMore()}>{t(list.error ? 'common_retry' : 'tw_dsw_activity_more')}</button> : null}
    {readError && !list.page?.nextChannelId ? <button type="button" onClick={() => {
      if (list.error) setListRevision(value => value + 1);
      if (managementRead?.error) setRevision(value => value + 1);
    }}>{t('common_retry')}</button> : null}
    {management?.assign ? <ChannelDutyEditor key={JSON.stringify([selected, actorChannelGeneration])} management={management} snapshot={snapshot} locale={locale} renderAvatar={renderAvatar}
      busy={busy || snapshot.offline} save={async (member, grant) => {
        const saved = await run({ op: 'duties', conversationId: selected, uid: member.uid, memberGeneration: member.generation, actorChannelGeneration, ...grant });
        if (saved) setRevision(value => value + 1);
        return saved;
      }} /> : null}
    {management?.canArchive ? <button type="button" className="tw-danger-btn" disabled={busy || snapshot.offline} onClick={() => setConfirmArchive(true)}>{t('teams_settings_channel_archive')}</button> : null}
    {management?.canArchive && confirmArchive ? <Dialog role="alertdialog" title={t('teams_settings_channel_archive')} description={t('teams_settings_channel_archive_body')} onClose={() => setConfirmArchive(false)}>
      <div className="tw-dialog-actions"><button type="button" data-autofocus onClick={() => setConfirmArchive(false)}>{t('common_cancel')}</button>
        <button type="button" className="tw-danger-btn" disabled={busy || snapshot.offline} onClick={() => { void run({ op: 'archive', conversationId: selected, actorChannelGeneration: 0 }).then(saved => {
          if (saved) { setConfirmArchive(false); select(''); setListRevision(value => value + 1); }
        }); }}>{t('teams_settings_channel_archive')}</button></div>
    </Dialog> : null}
  </div>;
}

export function ChannelDirectory({ workspace, snapshot, locale, navigationRevision, showHeading = true, onOpen }: Context & {
  navigationRevision?: number; showHeading?: boolean; onOpen(id: string, channelGeneration?: number): void;
}) {
  const t = useTeamsText(locale), team = snapshot.team!;
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false), [refresh, setRefresh] = useState(0);
  const { id, generation } = team;
  const directory = useChannelPages(workspace, id, generation, 'directory', true, refresh);
  const applicationPages = useApplicationPages<OwnApplication>(workspace, id, generation, JSON.stringify([snapshot.uid, id, generation]), refresh);
  const lease = useRef<AbortController>();
  const joining = useRef(false);
  const attempts = useRef(new Map<string, JoinAttempt>());
  useLayoutEffect(() => {
    const current = new AbortController();
    lease.current = current; joining.current = false; setBusy(false);
    return () => current.abort();
  }, [workspace, id, generation, navigationRevision]);
  const join = async (channel: DirectoryChannel) => {
    const current = lease.current, before = workspace.getSnapshot();
    if (!current || current.signal.aborted || joining.current || before.team?.id !== id || before.team.generation !== generation) return;
    const channelGeneration = channel.channelGeneration ?? 0;
    const application = applicationByChannel.get(channel.id);
    const status = applicationStatus(application?.status, directoryAdmission(channel, application));
    const attempt = joinAttempt(attempts.current.get(channel.id), channelGeneration, status);
    attempts.current.set(channel.id, attempt);
    let unchanged = true;
    const verifySelection = () => {
      const after = workspace.getSnapshot();
      unchanged &&= after.uid === before.uid && after.selectedConversationId === before.selectedConversationId
        && workspace.isCurrentScope({ teamId: id, generation }, before.authority);
    };
    const unwatch = workspace.subscribe(verifySelection);
    current.signal.addEventListener('abort', unwatch, { once: true });
    joining.current = true; setBusy(true); setActionError('');
    try {
      const result = await makeRequest(workspace, id, generation, { op: 'join', conversationId: channel.id, requestId: attempt.id, channelGeneration });
      attempts.current.delete(channel.id);
      verifySelection();
      if (result.status === 'joined' && !current.signal.aborted && unchanged) onOpen(channel.id, result.channelGeneration);
    } catch (e) { if (!current.signal.aborted) setActionError(channelError(e, locale)); }
    finally {
      current.signal.removeEventListener('abort', unwatch); unwatch();
      if (!current.signal.aborted) { joining.current = false; setBusy(false); setRefresh(value => value + 1); }
    }
  };
  const channels = directory.page?.channels ?? [];
  const applications = applicationPages.data?.applications ?? [];
  const applicationByChannel = new Map(applications.map(row => [row.conversationId, row]));
  const directoryIds = new Set(channels.map(channel => channel.id));
  const loadError = directory.error ?? applicationPages.error;
  const denied = /PERMISSION[_-]DENIED|FORBIDDEN|MEMBERSHIP_REQUIRED|CHANNEL_TEAM_REQUIRED/i.test(String(directory.error));
  const error = actionError || (denied ? t('tw_team_directory_denied') : loadError ? channelError(loadError, locale) : '');
  return <section className="tw-profile-directory">
    {showHeading ? <h3>{t('teams_settings_channel_directory')}</h3> : null}
    <p className="tw-hint">{t('tw_team_directory_hint')}</p>
    <button type="button" className="tw-link" disabled={busy} onClick={() => { setActionError(''); setRefresh(value => value + 1); }}>{t('teams_settings_refresh')}</button>
    {error ? <p role="alert" className="tw-error">{error}</p> : null}
    {!directory.page && !directory.error || applicationPages.loading && !applicationPages.data ? <p role="status">{t('teams_loading')}</p>
      : !error && !channels.length && !directory.page?.nextChannelId ? <p className="tw-empty-line" role="status">{t('tw_team_directory_empty')}</p> : null}
    <ul className="tw-channel-roster">{channels.map(channel => {
      const application = applicationByChannel.get(channel.id);
      const admission = directoryAdmission(channel, application);
      const status = applicationStatus(application?.status, admission);
      const action = t(channel.joined ? 'teams_settings_open_channel' : admission === 'approval' ? 'teams_settings_request_channel' : 'teams_settings_channel_join');
      return <li key={channel.id}><div className="tw-person-text"><b>{channel.title}</b><span>{channel.description}</span>
        {status && !channel.joined && status !== 'joined' ? <small>{t(statusKey[status])}</small> : null}</div>
        <button type="button" aria-label={`${action} · ${channel.title}`} disabled={busy || !channel.joined && status === 'pending'} onClick={() =>
          channel.joined ? onOpen(channel.id, channel.channelGeneration) : void join(channel)}>
          {action}
        </button>
      </li>;
    })}</ul>
    {directory.page?.nextChannelId ? <button type="button" className="tw-link" disabled={busy || directory.busy} onClick={() => void directory.loadMore()}>
      {t(directory.error ? 'common_retry' : 'tw_dsw_activity_more')}
    </button> : null}
    {applications.filter(row => !directoryIds.has(row.conversationId)).map(row =>
      <p key={row.id}>{row.title} · {t(statusKey[row.status])}{row.status === 'joined' ?
        <button type="button" aria-label={`${t('teams_settings_open_channel')} · ${row.title}`} onClick={() => onOpen(row.conversationId, row.channelGeneration)}>{t('teams_settings_open_channel')}</button> : null}</p>)}
    <ApplicationPageControls locale={locale} page={applicationPages} />
  </section>;
}

type ChannelJoinProps = Context & {
  invite: ChannelInvite; onClose(): void; onJoined?(): void; isCurrent?(): boolean;
  friendsApi?: FriendsApi; friendsWorkspace?: FriendsWorkspace; teamCode?: string; onTeamCodeUsed?(): void;
};

const noOffers = () => undefined;
const noSubscribe = () => () => undefined;

export function ChannelJoinDialog(props: ChannelJoinProps) {
  const { workspace, snapshot, invite: { teamId, conversationId, code } } = props;
  const generation = snapshot.teams.find(row => row.id === teamId)?.generation;
  const needTeam = generation === undefined && !snapshot.loading;
  const { workspace: openedFriends } = useFriendsWorkspace(needTeam ? props.friendsApi : undefined, workspace.api, snapshot.uid);
  const friendsWorkspace = props.friendsWorkspace?.uid === snapshot.uid ? props.friendsWorkspace : openedFriends;
  return <ChannelInviteDialog key={JSON.stringify([snapshot.uid, teamId, generation, conversationId, code])} {...props} generation={generation} friendsWorkspace={friendsWorkspace} />;
}

function ChannelInviteDialog({ workspace, snapshot, locale, invite, onClose, onJoined, isCurrent, generation, friendsWorkspace, teamCode, onTeamCodeUsed }: ChannelJoinProps & { generation: number | undefined }) {
  const t = useTeamsText(locale);
  const [busy, setBusy] = useState(false), [error, setError] = useState<unknown>(), [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<ChannelResponse>();
  const [checking, setChecking] = useState(false);
  const recheck = useCallback(() => setRefresh(value => value + 1), []);
  const attempt = useRef<JoinAttempt>();
  const friends = useSyncExternalStore(friendsWorkspace?.subscribe ?? noSubscribe, friendsWorkspace?.getSnapshot ?? noOffers, noOffers);
  const lifetime = useRef<AbortController>();
  const joining = useRef(false);
  const { teamId, conversationId, code } = invite;
  const offer = friends?.offers.find(row => row.teamId === teamId && row.expiresAt > Date.now());
  const conversation = snapshot.selectedTeamId === teamId ? snapshot.conversations.find(row => row.id === conversationId) : undefined;
  useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    joining.current = false;
    attempt.current = undefined;
    setBusy(false);
    return () => controller.abort();
  }, [workspace]);
  useEffect(() => {
    if (generation === undefined || joining.current) return;
    const controller = new AbortController();
    const dialog = lifetime.current;
    const active = () => !controller.signal.aborted && !dialog?.signal.aborted;
    setChecking(true); setError(undefined);
    void makeRequest(workspace, teamId, generation, { op: 'preview', conversationId, code }, controller.signal)
      .then(value => { if (active()) setResult(value); })
      .catch(e => { if (active()) { setResult(undefined); setError(e); } })
      .finally(() => { if (active()) setChecking(false); });
    return () => controller.abort();
  }, [workspace, teamId, generation, conversationId, code, refresh, conversation?.applicationRevision, conversation?.inviteRevision]);
  const stale = (error instanceof Error ? error.message : String(error)).includes('STALE_CHANNEL_MEMBERSHIP');
  const status = applicationStatus(result?.status, result?.channel?.admission);
  useChannelRecheck(generation !== undefined && !!result && !checking && !busy, recheck, result?.nextRefreshAt, applicantRefreshInterval);
  const close = () => {
    lifetime.current?.abort();
    onClose();
  };
  const join = async () => {
    const dialog = lifetime.current;
    if (generation === undefined || !result || checking || stale || !dialog || dialog.signal.aborted || joining.current || isCurrent?.() === false) return;
    joining.current = true;
    setBusy(true); setError(undefined);
    const channelGeneration = result.channelGeneration ?? result.channel?.channelGeneration ?? 0;
    attempt.current = joinAttempt(attempt.current, channelGeneration, status);
    try {
      const value = await makeRequest(workspace, teamId, generation, { op: 'join', conversationId, code,
        requestId: attempt.current.id, channelGeneration }, dialog.signal);
      if (dialog.signal.aborted || isCurrent?.() === false ||
          !workspace.getSnapshot().teams.some(row => row.id === teamId && row.generation === generation)) return;
      if (value.joined || value.status === 'joined') {
        workspace.openConversation(teamId, conversationId, { joined: true, channelGeneration: value.channelGeneration ?? value.channel?.channelGeneration });
        if (onJoined) { dialog.abort(); onJoined(); } else close();
      } else {
        if (value.status === 'rejected' || value.status === 'invalid') attempt.current = undefined;
        else if (value.status === 'pending') attempt.current.status = 'pending';
        setResult(previous => ({ ...previous, status: value.status }));
      }
    } catch (e) { if (!dialog.signal.aborted) setError(e); }
    finally {
      if (!dialog.signal.aborted) { joining.current = false; setBusy(false); }
    }
  };
  const acceptOffer = async () => {
    const dialog = lifetime.current;
    if (!offer?.version || !friendsWorkspace || !dialog || dialog.signal.aborted || joining.current || isCurrent?.() === false) return;
    joining.current = true;
    setBusy(true); setError(undefined);
    try {
      const error = await friendsWorkspace.acceptOffer(teamId, offer.version);
      if (dialog.signal.aborted || isCurrent?.() === false) return;
      if (error) setError(offerErrorText('acceptOffer', error, locale));
      else await workspace.refresh();
    } finally {
      if (!dialog.signal.aborted) { joining.current = false; setBusy(false); }
    }
  };
  return <div className="tw-scope"><Dialog title={result?.channel?.title ?? t('teams_settings_channel_join')} onClose={close}>
    {generation === undefined && snapshot.loading ? <p role="status">{t('teams_loading')}</p> : null}
    {generation === undefined && !snapshot.loading ? <>
      <p role="status">{t('teams_settings_channel_team_required')}</p>
      {offer ? <div><p>{t('teams_settings_channel_team_offer_fmt', offer.teamName, offer.fromName)}</p>
        <button type="button" disabled={busy || snapshot.busy} onClick={() => void acceptOffer()}>{t('friends_offer_join')}</button></div> : null}
      <JoinTeamFields key={teamCode ?? ''} workspace={workspace} snapshot={snapshot} locale={locale} initialCode={teamCode} expectedTeamId={teamId}
        isCurrent={() => !lifetime.current?.signal.aborted && isCurrent?.() !== false} onJoined={onTeamCodeUsed} />
    </> : null}
    {error ? <p role="alert">{typeof error === 'string' ? error : channelError(error, locale)}</p> : null}
    {result?.channel?.description ? <p>{result.channel.description}</p> : null}
    {status && status !== 'joined' ? <p role="status">{t(statusKey[status])}</p> : null}
    <div className="tw-dialog-actions"><button type="button" onClick={close}>{t('common_close')}</button>
      {status === 'pending' || stale || !result && (generation === undefined || !!error) ? <button type="button" disabled={busy || checking || snapshot.busy} onClick={() => {
        if (generation === undefined) void workspace.refresh(); else recheck();
      }}>{t('teams_settings_refresh')}</button> :
        result ? <button type="button" className="tw-primary" disabled={busy || checking}
          onClick={() => void join()}>{t(result.joined ? 'teams_settings_open_channel' : result.channel?.admission === 'approval' ? 'teams_settings_request_channel' : 'teams_settings_channel_join')}</button> : null}
    </div>
  </Dialog></div>;
}
