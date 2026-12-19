import type { TeamMember, TeamsApi, TeamSummary } from '../../../../packages/teams';
import { InviteFriendsDialog } from '../../../../packages/teams/friend-dialogs';
import type { FriendsApi } from '../../../../packages/teams/friends';
import { useFriendsWorkspace } from '../../../../packages/teams/useFriendsWorkspace';

/** D26 on the Teams page: watch friend cards while the invitation picker is open. */
export function InviteFriends({ friends, teams, uid, team, members, locale, refreshMembers, onClose }: {
  friends: FriendsApi; teams: TeamsApi; uid: string; team: Pick<TeamSummary, 'id' | 'name'>; members: readonly Pick<TeamMember, 'uid'>[]; locale: string;
  refreshMembers(): void; onClose(invited: string[]): void;
}) {
  const { workspace } = useFriendsWorkspace(friends, teams, uid, { feeds: 'cards' });
  return workspace ? <InviteFriendsDialog workspace={workspace} locale={locale} team={team} members={members} refreshMembers={refreshMembers} onClose={onClose} /> : null;
}
